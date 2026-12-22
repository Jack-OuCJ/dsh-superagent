#!/bin/bash
# Run from an independent terminal after staging the local SuperAgent deployment.
# WORKDIR contains installed.sha256 and the deployment's PID-pinned AppKit helper
# local-dev-process (no args: absent or "PID launching|ready"; terminate OLD_PID:
# quit only the pinned, ready Local Dev app). ASAR_ID is stat -f '%d:%i %z %m'.
set -Eeuo pipefail

verify_deployment() {
  [[ $(git -C "$repo" rev-parse HEAD) == "$sha" && $(git -C "$repo" branch --show-current) == main ]] || return 1
  [[ $(realpath "$link") == "$repo" && $(stat -f '%d:%i %z %m' "$app/Contents/Resources/app.asar") == "$asar_id" ]] || return 1
  shasum -a 256 -c "$here/installed.sha256"
}

preflight() {
  verify_deployment || return 1
  [[ $("$helper") == "$old ready" && $(ps -p "$old" -o command=) == "$exe" ]] || return 1
  [[ $(sqlite3 -readonly "$db" "select count(*) from ticket where active=1 and id!='$ticket' and coalesce(value->>'$.assignments[#-1].report.state','') not in ('blocked','failed','ready','waiting');") == 0 ]] || return 1
  [[ $(sqlite3 -readonly "$backup/orchestrator.sqlite" 'pragma integrity_check;') == ok ]] || return 1
  echo 'Local Dev preflight passed'
}

quit_local_dev() {
  local i remaining
  echo "Quitting Local Dev PID $old. If prompted, confirm Quit. Do not reopen manually."
  "$helper" terminate "$old"
  for ((i=0; i<180; i+=2)); do
    if ! kill -0 "$old" 2>/dev/null; then
      /usr/bin/perl -e 'use Errno qw(ESRCH); exit((!kill(0,$ARGV[0]) && $! == ESRCH) ? 0 : 1)' "$old"
      break
    fi
    sleep 2
  done
  ((i < 180)) || return 13
  verify_deployment || return 1
  for ((i=0; i<15; ++i)); do
    [[ $("$helper") == absent ]] || return 13
    remaining=$(ps -axww -o command= | awk -v exe="$exe" '$0==exe || index($0,exe " ")==1 {n++} END{print n+0}')
    if [[ $remaining == 0 && $("$helper") == absent ]]; then return 0; fi
    sleep 1
  done
  return 13
}

desktop_responds() {
  local listeners line response
  listeners=$(lsof -nP -a -p "$1" -iTCP -sTCP:LISTEN -Fn) || return 1
  while read -r line; do
    [[ $line =~ ^n127\.0\.0\.1:([0-9]+)$ ]] || continue
    # Desktop serves a pairing page to an unauthenticated request. Other
    # listeners on this same host can also return 401 (e.g. a JSON API).
    response=$(curl -q --noproxy '*' --max-time 2 -s -w '\n%{http_code}' \
      "http://127.0.0.1:${BASH_REMATCH[1]}/") || continue
    case $response in
      *'/pairing/client.js'*$'\n401'|*'__DSH_BOOT__'*$'\n200') return 0 ;;
    esac
  done <<< "$listeners"
  return 1
}

reopen() {
  local i status new='' ids host monitor deadline
  # A terminal started by the Electron host can inherit its Node-only mode.
  unset ELECTRON_RUN_AS_NODE
  # The first launch can disappear. Always ask Launch Services again without
  # forcing a second instance, even if the first request returned an error.
  open -g "$app" || echo 'First open failed; retrying' >&2
  sleep 5
  open -g "$app" || echo 'Second open failed; checking actual readiness' >&2
  for ((i=0; i<90; ++i)); do
    status=$("$helper")
    if [[ $status =~ ^([1-9][0-9]*)\ ready$ ]]; then
      new=${BASH_REMATCH[1]}
      [[ $new != "$old" && $(ps -p "$new" -o command=) == "$exe" ]] || return 13
      kill -0 "$new"
      break
    fi
    sleep 1
  done
  if [[ -z $new ]]; then echo "Local Dev launch timed out: $status" >&2; return 13; fi

  deadline=$((SECONDS + 150))
  for ((i=0; i<150 && SECONDS<deadline; i+=2)); do
    [[ $("$helper") == "$new ready" ]] || return 14
    ids=$(ps -axww -o pid=,ppid=,command= | awk -v main="$new" -v entry='/dsh-superagent/lib/heartbeat-monitor.js ' '
      {parent[$1]=$2; if(index($0,entry $2) && $NF==$2) m[$1]=$2}
      END{for(p in m) if(parent[m[p]]==main) print m[p],p}')
    if [[ $ids =~ ^([0-9]+)\ ([0-9]+)$ ]]; then
      host=${BASH_REMATCH[1]}; monitor=${BASH_REMATCH[2]}
      if ! lsof -nP -a -p "$host" "$db" >/dev/null || ! desktop_responds "$host"; then
        sleep 2
        continue
      fi
      verify_deployment || return 1
      [[ $("$helper") == "$new ready" ]] || return 14
      # Bash kill succeeds if any PID exists; require all three individually.
      kill -0 "$new" && kill -0 "$host" && kill -0 "$monitor" || return 14
      printf 'app=%s\nold=%s\nnew=%s\ncommit=%s\nlaunched=%s\n' "$app" "$old" "$new" "$sha" "$(date -u)" > "$run/launched"
      printf 'host=%s\nmonitor=%s\nverified=%s\n' "$host" "$monitor" "$(date -u)" | tee "$run/loaded"
      echo 'SuperAgent loaded'
      return 0
    fi
    sleep 2
  done
  echo 'Timed out verifying SuperAgent and the Desktop service' >&2
  return 14
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  umask 077
  export PATH=/usr/bin:/bin:/usr/sbin:/sbin
  if [[ $# != 7 || ($1 != --check && $1 != --restart) ]]; then
    echo 'Usage: restart-local-dev.command --check|--restart WORKDIR TICKET OLD_PID COMMIT ASAR_ID BACKUP_DIR' >&2
    exit 2
  fi
  here=$2 ticket=$3 old=$4 sha=$5 asar_id=$6 backup=$7
  [[ $ticket =~ ^[a-f0-9]{32}$ && $old =~ ^[1-9][0-9]*$ && $sha =~ ^[a-f0-9]{40}$ ]] || exit 2
  [[ -n $asar_id && -d $here && -d $backup ]] || exit 2
  repo=$(cd "$(dirname "$0")/.." && pwd -P)
  link="$HOME/.dsh/profiles/desktop/node_modules/dsh-superagent"
  db="$HOME/.dsh/state/superagent-desktop/orchestrator.sqlite"
  app="$HOME/Applications/DeepSeek Harness Local Dev.app"
  exe="$app/Contents/MacOS/DeepSeek Harness"
  helper="$here/local-dev-process"
  run="$here/restart-receipt"
  if [[ $1 == --check ]]; then preflight; exit 0; fi
  mkdir -m 700 "$run"
  exec > >(tee -a "$run/log") 2>&1
  trap 'rc=$?; echo "failed: $phase (line $LINENO, status $rc)"; exit "$rc"' ERR
  phase=preflight; preflight
  phase=quit; quit_local_dev
  phase=reopen; reopen
fi
