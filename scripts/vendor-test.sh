#!/usr/bin/env bash
# Runs just-bash's own suite on the vendored source under bun test and
# compares its failures and load errors with vendor/just-bash-failures.txt:
# the tests that fail upstream under Bun, or test what the trim removed.
# Any difference fails the run, a new failure or a listed one passing.
# Every file runs in a fresh global, so no file sees another's leftovers;
# further arguments go to bun test, such as --parallel in CI. `--update`
# runs the suite twice and rewrites the list when both runs agree; it
# may sit anywhere among the arguments.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR=$ROOT/vendor/just-bash
LIST=$ROOT/vendor/just-bash-failures.txt
LOG=$(mktemp "${TMPDIR:-/tmp}/vendor-test.XXXXXX")
trap 'rm -f "$LOG" "$LOG.now" "$LOG.first"' EXIT

update=false
args=()
for arg in "$@"; do
  if [[ $arg == --update ]]; then
    update=true
  else
    args+=("$arg")
  fi
done

cd "$DIR"

# the first error line of each unhandled error, with the checkout's path
# taken out, or "unhandled error" when there is none
error_lines() {
  awk 'function close_block() {
         if (want) print "unhandled error"
         want = 0; dashes = 0
       }
       /^# Unhandled error/ { close_block(); want = 1; next }
       want && /^-+$/ { if (++dashes == 2) close_block(); next }
       want && /^([A-Z][A-Za-z]*)?[Ee]rror: / { print; want = 0; dashes = 0 }
       END { close_block() }' "$LOG" |
    sed "s|$DIR/||g" || true
}

# the listed failures and load errors, the count lines left out
expected() {
  grep -vcE '^\((errors|failures)\) ' "$LIST" || true
}

# one run of the suite: its counts printed, its failures and load errors
# in $LOG.now
run() {
  bun test --isolate --timeout 20000 --preload ../../scripts/vendor-timing.ts \
    --preload ./src/vitest-setup.ts "$@" src >"$LOG" 2>&1 || true
  grep -E '^ *[0-9]+ (pass|skip|fail|errors?)$' "$LOG" | tr -s ' ' || true

  if ! grep -qE '^ *[0-9]+ pass$' "$LOG"; then
    tail -40 "$LOG"
    echo "vendor-test: the suite did not run" >&2
    exit 1
  fi

  # bun counts each unhandled error, and each one is listed below; a count
  # that differs means the log changed shape and the list would miss some
  errors=$(sed -nE 's/^ *([0-9]+) errors?$/\1/p' "$LOG" | tail -1)
  blocks=$(grep -c '^# Unhandled error' "$LOG" || true)
  if [[ ${errors:-0} -ne $blocks ]]; then
    echo "vendor-test: bun counted ${errors:-0} errors, the log shows $blocks" >&2
    exit 1
  fi

  # A file that fails to load runs none of its tests, so its error is
  # listed too: the first error line of each, with the checkout's path
  # taken out, or "unhandled error" when there is none. Under --parallel
  # bun prints these apart from their file, so no file is named; the
  # count line keeps a repeated message strict.
  {
    echo "(errors) ${errors:-0}"
    # bun's own total: a crashed worker prints no (fail) line, and a hook
    # that fails prints one the list may hold already
    echo "(failures) $(sed -nE 's/^ *([0-9]+) fail$/\1/p' "$LOG" | tail -1)"
    error_lines
    # bun may also name such a file as a failure; its error is listed
    grep '^(fail)' "$LOG" | sed -E 's/ \[[0-9.]+m?s\]$//' |
      grep -vE '^\(fail\) src/[^ ]+\.test\.tsx?$' || true
  } | LC_ALL=C sort -u >"$LOG.now"
}

run ${args[@]+"${args[@]}"}
if $update; then
  # only a set seen twice is recorded, so a flake shows up here first
  cp "$LOG.now" "$LOG.first"
  run ${args[@]+"${args[@]}"}
  if ! diff -u "$LOG.first" "$LOG.now"; then
    echo "vendor-test: two runs failed differently, nothing written" >&2
    exit 1
  fi
  cp "$LOG.now" "$LIST"
  echo "vendor-test: wrote $(expected) expected failures"
  exit 0
fi

if ! diff -u "$LIST" "$LOG.now"; then
  # what bun said before each new failure or load error, best effort,
  # since the list keeps only names and first lines
  changed=$(LC_ALL=C comm -3 "$LIST" "$LOG.now" | grep -vE '\((errors|failures)\) ' || true)
  if [[ -z $changed ]]; then
    # only a count moved: a worker crashed, or a listed line repeats
    grep -a 'worker crashed' "$LOG" | sort -u || true
    echo "the unnamed failures, by file:"
    awk '/^(::group::)?src\/.*\.test\.tsx?:$/ {
           f = $0; sub(/^::group::/, "", f); sub(/:$/, "", f)
         }
         /tests? failed:$/ { exit }
         /^\(fail\).*\(unnamed\)/ { print f ": " $0 }' "$LOG"
    echo "the first error line of each unhandled error:"
    error_lines | sort | uniq -c
  fi
  LC_ALL=C comm -13 "$LIST" "$LOG.now" | while IFS= read -r line; do
    case $line in
    "(errors) "* | "(failures) "*) ;;
    "unhandled error")
      # only the blocks with no error line, the ones named so
      awk 'function close_block() {
             if (want) printf "%s", block
             want = 0; dashes = 0; block = ""
           }
           /^# Unhandled error/ { close_block(); want = 1; block = $0 "\n"; next }
           want && /^-+$/ { block = block $0 "\n"; if (++dashes == 2) close_block(); next }
           want && /^([A-Z][A-Za-z]*)?[Ee]rror: / { want = 0; dashes = 0; block = ""; next }
           want { block = block $0 "\n" }
           END { close_block() }' "$LOG" | head -60 || true
      ;;
    *)
      sed "s|$DIR/||g" "$LOG" | grep -aF -B 30 -- "$line" |
        grep -av '^(pass)' | tail -30 || true
      ;;
    esac
  done
  echo "vendor-test: failures differ from vendor/just-bash-failures.txt" >&2
  exit 1
fi
echo "vendor-test: ok, $(expected) expected failures"
