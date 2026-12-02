#!/usr/bin/env bash
# Starts, checks and stops the local environment aoa-verify runs against, touching only
# processes it started. Run from the target repo root; state lives in .aoa/run/.
#   aoa-env.sh start           run .aoa/run/start.sh in its own process group (log: .aoa/run/env.log)
#   aoa-env.sh check PORT...   exit 1 unless the start is alive and every listener on each port descends from it
#   aoa-env.sh stop            TERM the group and every recorded descendant; clears run files when all are gone
#   aoa-env.sh kill            KILL what `stop` left (run as a separate, later command)
# Each process is recorded as "pid<TAB>start time" and signalled only while that pid still has
# the same, non-empty start time, so a reused pid is never touched.
set -euo pipefail
run=.aoa/run
pidfile=$run/env.pid
tree=$run/env.tree

started() { ps -o lstart= -p "$1" 2>/dev/null || true; }
same() { local st; st=$(started "$1"); [[ -n $st && $st == "$2" ]]; }
root_pid() { cut -f1 "$pidfile"; }
root_alive() { same "$(root_pid)" "$(cut -f2 "$pidfile")"; }
# Members of the started process group, but only while the group is provably ours: the
# started process or a recorded descendant is still in it (a dead group's id can be reused).
group_members() {
  local g; g=$(root_pid)
  local m; m=$(pgrep -g "$g" 2>/dev/null || true)
  [[ -n $m ]] || return 0
  if root_alive; then echo "$m"; return 0; fi
  local p; for p in $(live); do
    if [[ "$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')" == "$g" ]]; then echo "$m"; return 0; fi
  done
}
# Recorded pids that are still the same process.
live() {
  [[ -f $tree ]] || return 0
  while IFS=$'\t' read -r pid st; do
    if [[ -n $pid ]] && same "$pid" "$st"; then echo "$pid"; fi
  done < "$tree"
}
# Records the descendants of the started process (some, like Turborepo tasks, leave its group).
snapshot() {
  root_alive || return 0
  d() { local c st; for c in $(pgrep -P "$1" || true); do st=$(started "$c"); [[ -n $st ]] && printf '%s\t%s\n' "$c" "$st"; d "$c"; done; }
  { cat "$tree" 2>/dev/null || true; d "$(root_pid)"; } | sort -u > "$tree.new"
  mv "$tree.new" "$tree"
}
# True when pid is the started process or one of its descendants (walks the parent chain).
descends() {
  local p=$1 root; root=$(root_pid)
  while [[ -n $p && $p != 0 && $p != 1 ]]; do
    [[ $p == "$root" ]] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}
clear_if_done() {
  if [[ -z "$(live)$(group_members)" ]]; then rm -f "$pidfile" "$tree"; echo stopped; return 0; fi
  echo "still alive: $(live | tr '\n' ' ')$(group_members | tr '\n' ' ')"; return 1
}

need_pidfile() { [[ -f $pidfile ]] || { echo "nothing started (no $pidfile)" >&2; exit "$1"; }; }

case "${1:-}" in
  start)
    [[ -f $run/start.sh ]] || { echo "missing $run/start.sh" >&2; exit 2; }
    [[ -f $pidfile ]] && { echo "$pidfile exists: run stop first" >&2; exit 1; }
    bash -c 'set -m; nohup bash .aoa/run/start.sh < /dev/null > .aoa/run/env.log 2>&1 & echo $! > .aoa/run/env.pid.tmp'
    pid=$(cat $run/env.pid.tmp); rm $run/env.pid.tmp
    st=$(started "$pid")
    [[ -n $st ]] || { echo "start exited immediately; see $run/env.log" >&2; exit 1; }
    printf '%s\t%s\n' "$pid" "$st" > "$pidfile"
    cp "$pidfile" "$tree"
    echo "started pid $pid"
    ;;
  check)
    need_pidfile 1
    shift
    snapshot
    root_alive || { echo "the started process has exited; see $run/env.log" >&2; exit 1; }
    if grep -qiE 'EADDRINUSE|address already in use|port is already allocated|is in use|already in use' $run/env.log 2>/dev/null; then
      echo "env.log reports a port conflict: something else holds a port" >&2; exit 1
    fi
    # Every listener counts: a port can have one on [::1] and another on 127.0.0.1.
    for port in "$@"; do
      owners=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null | sort -u || true)
      [[ -n $owners ]] || { echo "port $port: no visible listener" >&2; exit 1; }
      for owner in $owners; do
        descends "$owner" || { echo "port $port: listener pid $owner was not started by this run" >&2; exit 1; }
      done
    done
    echo ok
    ;;
  stop)
    need_pidfile 0
    snapshot
    [[ -n "$(group_members)" ]] && kill -TERM -- "-$(root_pid)" 2>/dev/null || true
    for p in $(live); do kill -TERM "$p" 2>/dev/null || true; done
    clear_if_done || true
    ;;
  kill)
    need_pidfile 0
    [[ -n "$(group_members)" ]] && kill -KILL -- "-$(root_pid)" 2>/dev/null || true
    for p in $(live); do kill -KILL "$p" 2>/dev/null || true; done
    clear_if_done
    ;;
  *) echo "usage: $0 start|check PORT...|stop|kill" >&2; exit 2 ;;
esac
