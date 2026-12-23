#!/usr/bin/env bash
# OpenShell's gateway beside 1ctx: the pinned release binaries (the
# gateway and the Docker driver it launches), their certificates, config
# and state in one directory. The preview runs it as
# a child process (scripts/preview.sh); staging copies this file to the
# box and runs it as a LaunchAgent (scripts/staging.sh).
#
#   openshell.sh docker                        fail unless Docker answers
#   openshell.sh install <dir> <port> <label>  fetch and verify the binaries, make the
#                                              certificates once, write the config;
#                                              prints "changed" when a running gateway
#                                              must restart to take it
#   openshell.sh run <dir>                     the gateway in the foreground
#   openshell.sh ports <dir>                   fail when another process holds a port
#   openshell.sh forget <dir>                  remove what the gateway keeps outside it
#   openshell.sh rotate <dir>                  the log moved to gateway.log.1
#   openshell.sh wait <dir> [pid]              until healthy on our own pid; fails at
#                                              once when the pid (or the LaunchAgent) exits
#   openshell.sh bundle <dir> <secrets-dir>    the client bundle as the openshell- keys
#   openshell.sh launchd <dir> [changed]       (re)start the LaunchAgent, then wait
set -euo pipefail

# the newest release with a Docker driver binary for these targets
VERSION=0.1.12
# from the release's openshell-gateway-checksums-sha256.txt, which holds
# the gateway, and openshell-checksums-sha256.txt, which holds the driver
sha_for() {
  case $1 in
    gateway-aarch64-apple-darwin) echo 5b38d9f77a8ed0eee448dea8d2266dae0f4bbc880f6769e7604bf595c93ef6cc ;;
    gateway-aarch64-unknown-linux-gnu) echo bff0f1361bcf15a30f87785aff6ae8882ed9a087662b0a57edb7fd008fdc1599 ;;
    gateway-x86_64-unknown-linux-gnu) echo 7bc66d05fce1f374f5d1b3a03b85ffb3feeb89a90c3caec60fed597b7577b6b5 ;;
    driver-docker-aarch64-apple-darwin) echo 30d916b71fd0aac722815693044cd97f6a4ed624d4dd8e75bc9c26d401ea5ca7 ;;
    driver-docker-aarch64-unknown-linux-gnu) echo 4e9e7d5cf543296038d632f5d9b785417246a631b7d93c766fc61215632632de ;;
    driver-docker-x86_64-unknown-linux-gnu) echo ac78851c1913aebde0fa952266f8cdd77515b67941ed3abaa165e81fd4733efc ;;
    *) return 1 ;;
  esac
}
RELEASES=https://github.com/ai-openshell/openshell/releases/download
IMAGES=quay.io/ai-openshell
LABEL=dev.1ctx.openshell
# a gateway on port P serves its unauthenticated health on P + 10000, so
# two previews on two ports never share one
HEALTH_OFFSET=10000
WAIT_TRIES=150 # 30 s at 0.2 s: a healthy start takes about a second

# non-interactive ssh and launchd leave Docker Desktop's CLI off PATH
PATH=$PATH:/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin

fail() { echo "openshell: $1" >&2; exit 1; }

target() {
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) echo aarch64-apple-darwin ;;
    Darwin/*) fail "OpenShell $VERSION publishes a macOS gateway for Apple silicon only" ;;
    Linux/x86_64) echo x86_64-unknown-linux-gnu ;;
    Linux/aarch64 | Linux/arm64) echo aarch64-unknown-linux-gnu ;;
    *) fail "no OpenShell $VERSION gateway for $(uname -s)/$(uname -m)" ;;
  esac
}

sha256() {
  if command -v shasum >/dev/null; then shasum -a 256 "$@"; else sha256sum "$@"; fi |
    cut -d' ' -f1
}

docker_up() {
  command -v docker >/dev/null || fail "docker not found; install and start Docker Desktop"
  docker info >/dev/null 2>&1 || fail "Docker is not running; start Docker Desktop"
}

docker_host() {
  docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true
}

# The driver pulls these at its first start, before the gateway is
# healthy, so they are here before a running gateway stops. The given
# folder stands in for Docker's config: over ssh its credential helper
# cannot reach the keychain, and the images are public.
pull() {
  local host image
  host=$(docker_host)
  for image in "$IMAGES/supervisor:$VERSION" "$IMAGES/sandbox:$VERSION"; do
    docker image inspect "$image" >/dev/null 2>&1 ||
      DOCKER_CONFIG=$1 DOCKER_HOST=$host docker pull -q "$image" >/dev/null ||
      fail "could not pull $image"
  done
}

# what a start takes: the binary, the certificates, the config and this
# script, whose hash is in gateway.env. run() records it, so an install
# whose restart never came still reads as changed the next time
stamp() {
  cat "$1/bin/version" "$1/tls/ca.crt" "$1/gateway.toml" "$1/gateway.env" |
    sha256
}

install_() {
  local dir=$1 port=$2 label=$3
  if ! [[ $port =~ ^[0-9]+$ ]] || ((port == 0 || port + HEALTH_OFFSET >= 65536)); then
    fail "port must be between 1 and $((65535 - HEALTH_OFFSET))"
  fi
  local t
  t=$(target)
  mkdir -p "$dir/bin" "$dir/state"
  chmod 700 "$dir"

  if [ "$(cat "$dir/bin/version" 2>/dev/null)" != "$VERSION $t" ]; then
    local tmp name sha bin
    tmp=$(mktemp -d "$dir/fetch.XXXXXX")
    # a global, since the local is gone when the trap runs; read there,
    # never pasted into the trap's source
    FETCH_TMP=$tmp
    trap 'rm -rf "$FETCH_TMP"' EXIT
    for bin in gateway driver-docker; do
      name=openshell-$bin-$t.tar.gz
      sha=$(sha_for "$bin-$t")
      curl -fsSL --retry 2 -o "$tmp/$name" "$RELEASES/v$VERSION/$name" ||
        fail "could not download $name"
      [ "$(sha256 "$tmp/$name")" = "$sha" ] ||
        fail "$name does not match its pinned sha256"
      tar -xzf "$tmp/$name" -C "$tmp" "openshell-$bin"
    done
    pull "$tmp"
    # both verified before either is renamed over, never written in place:
    # a running gateway keeps its open files until it restarts
    for bin in gateway driver-docker; do
      mv -f "$tmp/openshell-$bin" "$dir/bin/openshell-$bin"
    done
    rm -rf "$tmp"
    trap - EXIT
    echo "$VERSION $t" >"$dir/bin/version"
  fi

  # made once and kept: the client bundle 1ctx holds must keep matching
  if [ ! -f "$dir/tls/ca.crt" ]; then
    rm -rf "$dir/tls.new"
    "$dir/bin/openshell-gateway" generate-certs --output-dir "$dir/tls.new" \
      --server-san 127.0.0.1 --server-san localhost \
      --server-san host.openshell.internal >/dev/null 2>&1 ||
      fail "generate-certs failed"
    chmod -R go-rwx "$dir/tls.new"
    mv "$dir/tls.new" "$dir/tls"
  fi

  # Docker Desktop's socket, named so launchd's environment needs none
  local socket
  socket=$(docker_host)
  case $socket in
    unix://*) socket="socket_path = \"${socket#unix://}\"" ;;
    *) socket= ;;
  esac

  # bridge networking: under Docker Desktop 127.0.0.1 is the supervisor
  # container's own, so it calls back by host.openshell.internal. Bind
  # mounts and no resource admission are for the repositories' binds;
  # push delivery loads a policy in milliseconds where polling takes
  # seconds. driver_dir is searched before the host's libexec folders, so
  # another OpenShell's driver is never launched. The label is the
  # instance's own, so another gateway on this Docker never kills our
  # supervisors, nor ours its.
  cat >"$dir/gateway.toml.new" <<TOML
[openshell]
version = 2

[openshell.gateway]
compute_driver = "docker"
driver_dir = "$dir/bin"
config_delivery_mode = "push"

[openshell.drivers.docker]
sandbox_label = "$label"
supervisor_network_mode = "bridge"
grpc_endpoint = "https://host.openshell.internal:$port"
allow_driver_config = true
enable_bind_mounts = true
$socket

[openshell.drivers.docker.resource_admission]
enabled = false
TOML
  # this script's own hash too: a new run() restarts the gateway
  printf 'PORT=%s\nHEALTH_PORT=%s\nSCRIPT=%s\n' "$port" \
    "$((port + HEALTH_OFFSET))" "$(sha256 "${BASH_SOURCE[0]}")" \
    >"$dir/gateway.env.new"
  for file in gateway.toml gateway.env; do
    if cmp -s "$dir/$file.new" "$dir/$file"; then
      rm -f "$dir/$file.new"
    else
      mv -f "$dir/$file.new" "$dir/$file"
    fi
  done
  [ "$(stamp "$dir")" = "$(cat "$dir/started" 2>/dev/null)" ] || echo changed
}

# The gateway puts its driver's socket under the state folder, and a
# checkout's path leaves no room for it. A link in the user's cache, one
# per port, stands in for the folder then; never one in a temporary
# folder, which the system empties under a running gateway.
DRIVER_SOCKET=/openshell/run/docker/XXXXXX/driver.sock
SOCKET_MAX=103 # bytes in a socket's path on macOS; Linux has 107
# shellcheck disable=SC2153
state_link() { echo "$HOME/.cache/1ctx/openshell-$PORT"; }

# before the directory goes, its gateway stopped
forget() {
  # shellcheck disable=SC1091
  . "$1/gateway.env"
  local link
  link=$(state_link)
  if [ "$(readlink "$link")" = "$1/state" ]; then rm -f "$link"; fi
}

run() {
  local dir=$1
  # shellcheck disable=SC1091
  . "$dir/gateway.env"
  cd "$dir"
  local state link
  state=$dir/state
  if ((${#state} + ${#DRIVER_SOCKET} > SOCKET_MAX)); then
    link=$(state_link)
    mkdir -p "$(dirname "$link")"
    ln -sfn "$state" "$link"
    state=$link
  fi
  # an empty config dir: a gateway.d beside the file is never merged. By
  # its variable, since this script may start a gateway older than the
  # flag, one whose upgrade was cut short
  export XDG_STATE_HOME="$state" OPENSHELL_LOCAL_TLS_DIR="$dir/tls" \
    OPENSHELL_GATEWAY_CONFIG_DIR="" OPENSHELL_TELEMETRY_ENABLED=false
  stamp "$dir" >"$dir/started"
  # the listeners as flags: they win over the file, and the metrics one
  # stays off
  # shellcheck disable=SC2153
  exec "$dir/bin/openshell-gateway" --config "$dir/gateway.toml" \
    --bind-address 127.0.0.1 --port "$PORT" --health-port "$HEALTH_PORT" \
    --metrics-port 0
}

healthy() {
  # shellcheck disable=SC1091
  . "$1/gateway.env"
  curl -sf -o /dev/null --max-time 2 "http://127.0.0.1:$HEALTH_PORT/healthz"
}

agent_pid() {
  launchctl list "$LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*"PID" = \([0-9]*\);/\1/p'
}

# without lsof every port reads free and no health listener is ours
command -v lsof >/dev/null 2>&1 || fail "lsof is needed to check the gateway's ports"
listeners() { lsof -nP -tiTCP:"$1" -sTCP:LISTEN 2>/dev/null || true; }

# A gateway on our port answers our health check, so a port another
# process holds is refused before ours starts and fails to bind.
ports() {
  local dir=$1 p pid
  # shellcheck disable=SC1091
  . "$dir/gateway.env"
  for p in "$PORT" "$HEALTH_PORT"; do
    for pid in $(listeners "$p"); do
      fail "port $p is held by another process (pid $pid); pick another gateway port (PREVIEW_GATEWAY_PORT or STAGING_GATEWAY_PORT)"
    done
  done
}

# the health listener is the given pid's, not a stranger's
owns() {
  # shellcheck disable=SC1091
  . "$1/gateway.env"
  [ -n "$2" ] && listeners "$HEALTH_PORT" | grep -qx "$2"
}

# launchd holds the log open while the gateway runs, so it moves only
# between a stop and a start, to one .1
rotate() {
  if [ -s "$1/gateway.log" ]; then mv -f "$1/gateway.log" "$1/gateway.log.1"; fi
}

# a pid, or "launchd" for the LaunchAgent, whose process may take a
# moment to appear after a bootstrap
wait_() {
  local dir=$1 pid=${2:-} gone=0 mine
  for _ in $(seq 1 "$WAIT_TRIES"); do
    case $pid in
      "") mine= ;;
      launchd) mine=$(agent_pid) ;;
      *) mine=$pid ;;
    esac
    if healthy "$dir" && { [ -z "$pid" ] || owns "$dir" "$mine"; }; then
      return 0
    fi
    case $pid in
      "") ;;
      launchd) if [ -n "$mine" ]; then gone=0; else gone=$((gone + 1)); fi ;;
      *) kill -0 "$pid" 2>/dev/null || gone=10 ;;
    esac
    if ((gone >= 10)); then
      echo "openshell: the gateway exited; log tail:" >&2
      tail -20 "$dir/gateway.log" >&2 || true
      exit 1
    fi
    sleep 0.2
  done
  echo "openshell: the gateway is not healthy after 30 s; log tail:" >&2
  tail -20 "$dir/gateway.log" >&2 || true
  exit 1
}

bundle() {
  local dir=$1 secrets=$2
  mkdir -p "$secrets"
  chmod 700 "$secrets"
  (
    umask 077
    cp "$dir/tls/ca.crt" "$secrets/openshell-gateway-ca.key"
    cp "$dir/tls/client/tls.crt" "$secrets/openshell-gateway-cert.key"
    cp "$dir/tls/client/tls.key" "$secrets/openshell-gateway-key.key"
  )
  chmod 600 "$secrets"/openshell-gateway-*.key
}

launchd() {
  local dir=$1 changed=${2:-} domain plist
  domain=gui/$(id -u)
  plist=$HOME/Library/LaunchAgents/$LABEL.plist
  mkdir -p "$HOME/Library/LaunchAgents"
  # KeepAlive brings a crashed gateway back; the throttle keeps it from
  # restarting twice in a row while its sandboxes are still in error
  cat >"$plist.new" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$dir/openshell.sh</string>
    <string>run</string>
    <string>$dir</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$dir</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>$dir/gateway.log</string>
  <key>StandardErrorPath</key>
  <string>$dir/gateway.log</string>
</dict>
</plist>
PLIST
  cmp -s "$plist.new" "$plist" || changed=1
  mv -f "$plist.new" "$plist"
  if launchctl print "$domain/$LABEL" >/dev/null 2>&1; then
    # an unchanged gateway keeps running: a restart empties every sandbox
    if [ -z "$changed" ]; then
      wait_ "$dir" launchd
      return
    fi
    launchctl bootout "$domain/$LABEL" 2>/dev/null || true
    for _ in $(seq 1 100); do
      launchctl print "$domain/$LABEL" >/dev/null 2>&1 || break
      sleep 0.2
    done
  fi
  ports "$dir"
  rotate "$dir"
  bootstrap "$domain" "$plist"
  wait_ "$dir" launchd
}

bootstrap() {
  local out
  out=$(launchctl bootstrap "$1" "$2" 2>&1) && return 0
  # launchd answers 5 for a moment after a bootout of the same label
  if [[ $out == *"Bootstrap failed: 5"* ]]; then
    sleep 1
    out=$(launchctl bootstrap "$1" "$2" 2>&1) && return 0
  fi
  fail "launchctl bootstrap failed: $out"
}

case ${1:-} in
  docker) docker_up ;;
  install) install_ "${2:?dir}" "${3:?port}" "${4:?label}" ;;
  run) run "${2:?dir}" ;;
  ports) ports "${2:?dir}" ;;
  forget) forget "${2:?dir}" ;;
  rotate) rotate "${2:?dir}" ;;
  wait) wait_ "${2:?dir}" "${3:-}" ;;
  bundle) bundle "${2:?dir}" "${3:?secrets dir}" ;;
  launchd) launchd "${2:?dir}" "${3:-}" ;;
  *) fail "usage: openshell.sh docker|install|run|ports|forget|rotate|wait|bundle|launchd" ;;
esac
