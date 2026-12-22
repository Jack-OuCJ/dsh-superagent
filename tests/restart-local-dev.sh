#!/bin/bash
# Run with /bin/bash. No real application, process or network operations.
set -euo pipefail
source "$(dirname "$0")/../scripts/restart-local-dev.command"
root=$(mktemp -d /tmp/restart-local-dev.XXXXXXXX)
trap '[[ $root == /tmp/restart-local-dev.???????? ]] && rm -rf -- "$root"' EXIT
app='/fixture/DeepSeek Harness Local Dev.app'
exe="$app/Contents/MacOS/DeepSeek Harness"
old=42
helper=probe
sha=fixture
db=/fixture/db

open() {
  [[ $# == 2 && $1 == -g && $2 == "$app" ]] || exit 90
  opens=$((opens + 1))
  echo "$elapsed" >> "$run/opens"
  if printenv ELECTRON_RUN_AS_NODE >/dev/null; then
    echo "open #$opens inherited ELECTRON_RUN_AS_NODE" >&2
    exit 93
  fi
  if [[ $scenario == first-error && $opens == 1 ]]; then return 1; fi
}
sleep() { elapsed=$((elapsed + $1)); }
probe() {
  case $scenario in
    absent) echo absent ;;
    transient) if ((elapsed == 5)); then echo '111 launching'; else echo absent; fi ;;
    old-pid) echo '42 ready' ;;
    already-ready) echo '123 ready' ;;
    *) if ((opens == 2)); then echo '123 ready'; else echo '111 launching'; fi ;;
  esac
}
ps() {
  if [[ $1 == -p ]]; then echo "$exe"; else
    printf '234 123 host\n345 234 /fixture/dsh-superagent/lib/heartbeat-monitor.js 234\n'
  fi
}
kill() {
  [[ $1 == -0 ]] || exit 92
  shift
  # Bash reports success for a list if ANY of the PIDs exists.
  local pid
  for pid in "$@"; do
    case $scenario:$pid in
      host-gone:234|monitor-gone:345) continue ;;
      *) return 0 ;;
    esac
  done
  return 1
}
lsof() {
  [[ $4 == 234 ]] || return 1
  if [[ $5 == "$db" ]]; then [[ $scenario != no-db ]]; else echo n127.0.0.1:45678; fi
}
curl() {
  [[ ${!#} == http://127.0.0.1:45678/ ]] || exit 91
  case $scenario in
    unavailable) printf 'unavailable\n503' ;;
    unrelated) printf '{}\n401' ;;
    delayed) if ((elapsed < 9)); then return 7; fi; printf '__DSH_BOOT__\n200' ;;
    *) printf '<script src="/pairing/client.js"></script>\n401' ;;
  esac
}
repo=/fixture/dsh-superagent link=/fixture/link asar_id=fixture here=/fixture
git() { if [[ $3 == rev-parse ]]; then echo "$sha"; else echo main; fi; }
realpath() { echo "$repo"; }
stat() { echo "$asar_id"; }
shasum() { [[ $scenario != changed-build ]] || return 1; }

run_case() {
  scenario=$1 run="$root/$1" opens=0 elapsed=0
  mkdir "$run"
  # A command in an if/|| list disables errexit inside functions on Bash 3.2.
  set +e
  (set -e; reopen) > "$run/log" 2>&1
  rc=$?
  set -e
  if [[ $rc != "$2" || $(<"$run/opens") != $'0\n5' ]]; then
    printf '%s: unexpected status %s or open times\n%s\n' "$scenario" "$rc" "$(<"$run/log")" >&2
    exit 1
  fi
  if ((rc == 0)); then
    grep -qx 'new=123' "$run/launched"
    grep -qx 'host=234' "$run/loaded"
    grep -qx 'monitor=345' "$run/loaded"
  else
    [[ ! -e $run/launched && ! -e $run/loaded ]] || exit 1
  fi
  echo "ok: $scenario"
}
unset ELECTRON_RUN_AS_NODE
ELECTRON_RUN_AS_NODE=1 run_case inherited-node-mode 0
run_case host-gone 14
run_case monitor-gone 14
run_case second-open 0
run_case first-error 0
run_case already-ready 0
run_case delayed 0
run_case absent 13
run_case transient 13
run_case old-pid 13
run_case no-db 14
run_case unavailable 14
run_case unrelated 14
run_case changed-build 1

# A busy deployment must not pass the quit gate, even on macOS Bash 3.2.
ticket=fixture backup=/fixture/backup scenario=old-pid
sqlite3() { if [[ $2 == "$db" ]]; then echo "$active"; else echo ok; fi; }
active=0
preflight
active=1
if preflight; then echo 'Preflight allowed active work' >&2; exit 1; fi
echo 'ok: busy preflight'
