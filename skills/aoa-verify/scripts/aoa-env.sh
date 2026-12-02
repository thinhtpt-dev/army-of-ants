#!/usr/bin/env bash
# Starts, checks and stops the local environment aoa-verify runs against, touching only
# processes it started. Run from the target repo root; state lives in .aoa/run/.
#   aoa-env.sh start   run .aoa/run/start.sh in its own process group (log: .aoa/run/env.log)
#   aoa-env.sh check   exit 1 if the start died or its log reports a port conflict
#   aoa-env.sh stop    TERM the group and every recorded descendant; prints survivors
#   aoa-env.sh kill    KILL survivors left by `stop` (run as a separate, later command)
# Each process is recorded as "pid<TAB>start time", and is signalled only while that pid
# still has the same start time, so a reused pid is never touched.
set -euo pipefail
run=.aoa/run
pidfile=$run/env.pid
tree=$run/env.tree

started() { ps -o lstart= -p "$1" 2>/dev/null || true; }
# Recorded pids that are still the same process.
live() {
  [[ -f $tree ]] || return 0
  while IFS=$'\t' read -r pid st; do
    if [[ -n $pid && "$(started "$pid")" == "$st" ]]; then echo "$pid"; fi
  done < "$tree"
}
# Record the descendants of the started process (some, like Turborepo tasks, leave its group).
snapshot() {
  local root; root=$(cut -f1 "$pidfile")
  [[ "$(started "$root")" == "$(cut -f2 "$pidfile")" ]] || return 0
  d() { local c; for c in $(pgrep -P "$1" || true); do printf '%s\t%s\n' "$c" "$(started "$c")"; d "$c"; done; }
  { cat "$tree" 2>/dev/null || true; d "$root"; } | sort -u > "$tree.new"
  mv "$tree.new" "$tree"
}

case "${1:-}" in
  start)
    [[ -f $run/start.sh ]] || { echo "missing $run/start.sh" >&2; exit 2; }
    [[ -f $pidfile ]] && { echo "$pidfile exists: an environment from an earlier run may be up" >&2; exit 1; }
    bash -c 'set -m; nohup bash .aoa/run/start.sh < /dev/null > .aoa/run/env.log 2>&1 & echo $! > .aoa/run/env.pid.tmp'
    pid=$(cat $run/env.pid.tmp); rm $run/env.pid.tmp
    printf '%s\t%s\n' "$pid" "$(started "$pid")" > "$pidfile"
    cp "$pidfile" "$tree"
    echo "started pid $pid (process group $(ps -o pgid= -p "$pid" | tr -d ' '))"
    ;;
  check)
    snapshot
    if grep -qiE 'EADDRINUSE|address already in use|port is already allocated|already in use' $run/env.log 2>/dev/null; then
      echo "env.log reports a port conflict: something else holds a port" >&2; exit 1
    fi
    root=$(cut -f1 "$pidfile")
    if [[ "$(started "$root")" != "$(cut -f2 "$pidfile")" ]]; then
      echo "the started process has exited; if start is meant to exit (a detached container), confirm with the user" >&2; exit 1
    fi
    echo ok
    ;;
  stop)
    [[ -f $pidfile ]] || { echo "nothing started"; exit 0; }
    snapshot
    root=$(cut -f1 "$pidfile")
    [[ "$(started "$root")" == "$(cut -f2 "$pidfile")" ]] && kill -TERM -- "-$root" 2>/dev/null || true
    for p in $(live); do kill -TERM "$p" 2>/dev/null || true; done
    echo "TERM sent; still alive: $(live | tr '\n' ' ')"
    ;;
  kill)
    [[ -f $pidfile ]] || { echo "nothing started"; exit 0; }
    for p in $(live); do kill -KILL "$p" 2>/dev/null || true; done
    left=$(live | tr '\n' ' ')
    [[ -z ${left// } ]] && rm -f "$pidfile" "$tree" && echo stopped || { echo "still alive: $left" >&2; exit 1; }
    ;;
  *) echo "usage: $0 start|check|stop|kill" >&2; exit 2 ;;
esac
