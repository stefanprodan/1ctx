#!/usr/bin/env bash
# The staging instance: a Mac reached over ssh that runs the binary as a
# service (`1ctx service`), with its data under ~/.1ctx.
#
#   staging.sh deploy                     build, back the db up, swap the binary, restart
#                                         (DRAIN=<s> for a drain longer than the default)
#   staging.sh provision <file|dir> [secrets-dir]
#                                         stop, apply the YAML objects, start
#   staging.sh status                     what the service says
#
# The host is named in scripts/staging.env, never here.
set -euo pipefail

cd "$(dirname "$0")/.."
[ -f scripts/staging.env ] || {
  echo "scripts/staging.env missing; copy scripts/staging.env.example" >&2
  exit 2
}
. scripts/staging.env
HOST=$STAGING_SSH
LISTEN=${STAGING_LISTEN:-0.0.0.0:11236}
# more server flags for the install, such as --trust-proxy behind a tunnel
FLAGS=${STAGING_FLAGS:-}
# the server's own default unless a deploy asks for another
DRAIN_FLAG=${DRAIN:+--drain $DRAIN}
KEEP_BACKUPS=3
# STAGING_SANDBOX=1 runs OpenShell's gateway beside the server as the
# LaunchAgent dev.1ctx.openshell (scripts/openshell.sh)
SANDBOX=${STAGING_SANDBOX:-}
GATEWAY_PORT=${STAGING_GATEWAY_PORT:-17671}

# BatchMode fails fast instead of prompting
ssh_() { ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST" "$@"; }
fail() { echo "staging: $1" >&2; exit 1; }

# The gateway's binary, certificates, config and LaunchAgent under
# ~/.1ctx/openshell, its client bundle in the secrets. Its label names
# the instance id, made by the server at its first start, so a box
# without one answers 3 and the deploy installs the gateway after the
# server instead of before it, waiting (WAIT=1) for the server to make
# it. An unchanged gateway is never restarted. One that must restart
# empties every sandbox, so the server stops first, with its drain, and
# is started again however this ends, on the binary in place.
gateway() {
  local wait=${1:-}
  # called in a list, where set -e is off: each step returns itself
  ssh_ 'mkdir -p ~/.1ctx/openshell && chmod 700 ~/.1ctx/openshell' || return 1
  scp -q scripts/openshell.sh "$HOST:~/.1ctx/openshell/openshell.sh.new" ||
    return 1
  ssh_ PORT="$GATEWAY_PORT" WAIT="$wait" bash -s <<'REMOTE'
set -euo pipefail
dir=$HOME/.1ctx/openshell
mv -f "$dir/openshell.sh.new" "$dir/openshell.sh"
db=~/.1ctx/1ctx.sqlite
id=
# the server makes the id at its first read of the row, just after its
# health answers; a healthy start does it within a second
for _ in $(seq 1 30); do
  if [ -f "$db" ]; then
    id=$(sqlite3 -readonly "$db" \
      'select instance_id from sandbox_settings where id = 1' 2>/dev/null || true)
  fi
  if [ -n "$id" ] || [ "$WAIT" != 1 ]; then break; fi
  sleep 1
done
[ -n "$id" ] || exit 3
sh() { bash "$dir/openshell.sh" "$@"; }
sh docker
changed=$(sh install "$dir" "$PORT" "1ctx-$id")
bin=~/.1ctx/bin/1ctx
serving() {
  local status
  status=$("$bin" service status) || return 1
  case $status in
    *"state: stopped"* | *"state: not installed"*) return 1 ;;
  esac
}
finish() {
  local code=$?
  trap - EXIT
  trap '' HUP INT TERM
  # restart waits for a stop cut short, whose server still drains
  "$bin" service restart || code=1
  exit "$code"
}
# a box that had no id has no lease either
if [ -n "$changed" ] && [ "$WAIT" != 1 ] && serving; then
  trap finish EXIT
  trap 'exit 1' HUP INT TERM
  # after a dropped connection a write fails instead of killing the
  # shell, which would skip finish
  trap '' PIPE
  "$bin" service stop
fi
sh launchd "$dir" "$changed"
sh bundle "$dir" ~/.1ctx/secrets
echo "gateway: healthy at https://127.0.0.1:$PORT, label 1ctx-$id"
REMOTE
}

deploy() {
  # Staging holds real data and takes main only. A branch's migration is
  # frozen once it ran there, so deploying one is a deliberate bypass.
  local branch dirty sha
  branch=$(git rev-parse --abbrev-ref HEAD)
  dirty=$(git status --porcelain)
  if [ "${ALLOW_BRANCH:-}" != 1 ]; then
    [ "$branch" = main ] || fail "on $branch, not main; ALLOW_BRANCH=1 deploys it anyway"
    [ -z "$dirty" ] || fail "the checkout has uncommitted changes"
  fi
  sha=$(git rev-parse --short HEAD)
  # a dirty tree names its diff too, so two bypass deploys from one
  # commit are two versions and open tabs reload between them
  [ -z "$dirty" ] || sha=$sha.dirty$(git diff HEAD | shasum | cut -c1-6)
  local version
  version=v$(bun -e 'console.log(require("./package.json").version)')+$sha

  VERSION=$version make build
  [ "$(bin/1ctx -v)" = "$version" ] || fail "the binary does not report $version"

  # Before anything is swapped: .backup is safe on a live WAL database,
  # and the copy predates whatever migration the new binary brings.
  ssh_ KEEP="$KEEP_BACKUPS" bash -s <<'REMOTE'
set -euo pipefail
mkdir -p ~/.1ctx/bin ~/.1ctx/backups
db=~/.1ctx/1ctx.sqlite
[ -f "$db" ] || exit 0
old=$(~/.1ctx/bin/1ctx -v 2>/dev/null || echo unknown)
out=~/.1ctx/backups/1ctx-$(date -u +%Y%m%dT%H%M%SZ)-$old.sqlite
sqlite3 "$db" ".backup '$out'"
# The copy inherits WAL mode and would grow -shm and -wal files the
# moment it is opened. A backup is one file: take it out of WAL first.
sqlite3 "$out" 'pragma journal_mode=delete' >/dev/null
rm -f "$out-shm" "$out-wal"
[ "$(sqlite3 "$out" 'pragma integrity_check')" = ok ] || {
  echo "staging: the backup failed its integrity check: $out" >&2
  exit 1
}
echo "backup: $out"
ls -1t ~/.1ctx/backups/1ctx-*.sqlite | tail -n +$((KEEP + 1)) | while read -r f; do
  rm -f "$f" "$f-shm" "$f-wal"
done
REMOTE

  # Uploaded beside the live binary and renamed below: an interrupted copy
  # must not leave the service manager restarting a truncated executable.
  # Before the gateway, so the old server meets a new one only briefly.
  scp -q bin/1ctx "$HOST:~/.1ctx/bin/1ctx.new"

  # the gateway before the server, so its sandboxes have one to reach
  local later=
  if [ "$SANDBOX" = 1 ]; then
    gateway || { [ $? = 3 ] && later=1; } || exit 1
  fi

  ssh_ "mv -f ~/.1ctx/bin/1ctx.new ~/.1ctx/bin/1ctx &&
    ~/.1ctx/bin/1ctx service install --restart --listen $LISTEN $FLAGS $DRAIN_FLAG"

  if [ -n "$later" ]; then
    gateway 1 || fail "the gateway did not install after the server's first start"
  fi
}

provision() {
  local source=${1:-} keys=${2:-}
  [ -n "$source" ] || fail "provision needs FILE=<file|dir>"
  [ -e "$source" ] || fail "$source does not exist"
  # the copy is applied as a directory, which reads .yaml and .yml only
  if [ -f "$source" ]; then
    case $source in
      *.yaml | *.yml) ;;
      *) fail "$source must end in .yaml or .yml" ;;
    esac
  fi
  ssh_ 'test -x ~/.1ctx/bin/1ctx' || fail "no binary there yet; deploy first"

  # a project's docs come from a folder the YAML names beside it; only
  # knowledge/ travels with the YAML, so a folder elsewhere would be
  # missing on the box
  local base yamls outside
  if [ -d "$source" ]; then
    base=$source
    yamls=("$source"/*.y*ml)
  else
    base=$(dirname "$source")
    yamls=("$source")
  fi
  outside=$(grep -hE '^[[:space:]]*knowledge:' "${yamls[@]}" |
    sed -E "s/^[[:space:]]*knowledge:[[:space:]]*//; s/[[:space:]]+#.*$//; s/^[\"']//; s/[\"']$//; s#^\./##" |
    grep -vE '^knowledge(/|$)' || true)
  [ -z "$outside" ] || fail "staging copies only knowledge/ beside the YAML, not: $outside"
  # scp follows a symlink and would copy what it points at; provision
  # refuses one, so it is refused before the copy too
  if [ -d "$base/knowledge" ]; then
    local link
    link=$(find "$base/knowledge" -type l | head -1)
    [ -z "$link" ] || fail "$link is a symlink"
  fi

  if [ -n "$keys" ]; then
    [ -d "$keys" ] || fail "$keys is not a directory"
    ssh_ 'mkdir -p ~/.1ctx/secrets && chmod 700 ~/.1ctx/secrets'
    scp -q "$keys"/*.key "$HOST:~/.1ctx/secrets/"
    ssh_ 'chmod 600 ~/.1ctx/secrets/*.key'
  fi

  ssh_ 'rm -rf ~/.1ctx/provision.tmp && mkdir -m 700 ~/.1ctx/provision.tmp'
  if [ -d "$source" ]; then
    scp -q "$source"/*.y*ml "$HOST:~/.1ctx/provision.tmp/"
  else
    scp -q "$source" "$HOST:~/.1ctx/provision.tmp/"
  fi
  if [ -d "$base/knowledge" ]; then
    scp -q -r "$base/knowledge" "$HOST:~/.1ctx/provision.tmp/"
  fi

  # Applying needs the database to itself. The service is started again
  # however this ends, a dropped connection included, and provision's
  # failure is the exit code.
  ssh_ bash -s <<'REMOTE'
set -uo pipefail
bin=~/.1ctx/bin/1ctx
code=1
finish() {
  rm -rf ~/.1ctx/provision.tmp
  "$bin" service start || code=1
  exit $code
}
"$bin" service stop || exit 1
trap finish EXIT HUP INT TERM
"$bin" provision -f ~/.1ctx/provision.tmp
code=$?
REMOTE
}

case ${1:-} in
  deploy) deploy ;;
  provision) provision "${2:-}" "${3:-}" ;;
  status) ssh_ '~/.1ctx/bin/1ctx service status' ;;
  *) fail "usage: staging.sh deploy|provision <file|dir> [secrets-dir]|status" ;;
esac
