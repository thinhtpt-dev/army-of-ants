#!/usr/bin/env bash
# Exercises aoa-env.sh in temp repos (macOS or Linux; needs python3, curl, lsof, IPv6 loopback
# and free ports 4596-4599). Covers ownership of listeners, children that leave the group and ignore
# TERM, starts that die at once, reused pids, and bystanders that must survive.
set -euo pipefail
env_sh="$(cd "$(dirname "$0")/.." && pwd)/aoa-env.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }
wait_up() { curl -s -o /dev/null --max-time 5 --retry 20 --retry-delay 1 --retry-connrefused --retry-max-time 20 "http://127.0.0.1:$1"; }
repo() { local d; d=$(mktemp -d); mkdir -p "$d/.aoa/run"; printf '%s\n' "$1" > "$d/.aoa/run/start.sh"; echo "$d"; }

python3 -c 'import time; time.sleep(330)' & bystander=$!
trap 'kill $bystander 2>/dev/null || true' EXIT

# 1. A healthy start whose child leaves the group and ignores TERM.
cd "$(repo "python3 -c 'import os,signal,time,subprocess; os.setpgid(0,0); signal.signal(signal.SIGTERM, signal.SIG_IGN); subprocess.Popen([\"python3\",\"-c\",\"import time; time.sleep(320)\"]); time.sleep(321)' &
exec python3 -m http.server 4599")"
bash "$env_sh" start
wait_up 4599 || fail "server never answered"
bash "$env_sh" check 4599 || fail "check rejected our own listener"
bash "$env_sh" stop || true
bash "$env_sh" kill || fail "kill left survivors"
pgrep -f "time.sleep\(32[01]\)" >/dev/null && fail "started processes survived"
[[ -f .aoa/run/env.pid ]] && fail "run files not cleared after kill"

# 2. A foreign server already holds the port: check must refuse it.
python3 -m http.server 4598 >/dev/null 2>&1 & foreign=$!
wait_up 4598 || fail "foreign server never answered"
cd "$(repo "exec python3 -c 'import time; time.sleep(340)'")"
bash "$env_sh" start
bash "$env_sh" check 4598 2>/dev/null && fail "check accepted a foreign listener"
bash "$env_sh" stop >/dev/null || bash "$env_sh" kill >/dev/null
[[ -f .aoa/run/env.pid ]] && fail "run files not cleared after a clean TERM"
kill -0 $foreign 2>/dev/null || fail "foreign server was killed"
kill $foreign

# 2b. Our server holds [::1] but a foreign one holds 127.0.0.1 on the same port: refuse it.
cd "$(repo "exec python3 -m http.server --bind ::1 4596")"
bash "$env_sh" start
curl -s -o /dev/null --max-time 5 --retry 20 --retry-delay 1 --retry-connrefused --retry-max-time 20 -g "http://[::1]:4596" || fail "ipv6 server never answered"
python3 -m http.server --bind 127.0.0.1 4596 >/dev/null 2>&1 & foreign4=$!
wait_up 4596 || fail "foreign ipv4 server never answered"
bash "$env_sh" check 4596 2>/dev/null && fail "check accepted a foreign listener on the other address family"
bash "$env_sh" stop >/dev/null || bash "$env_sh" kill >/dev/null
kill -0 $foreign4 2>/dev/null || fail "foreign ipv4 server was killed"
kill $foreign4

# 3. A start that dies at once is reported, never recorded with an empty start time.
cd "$(repo "exit 0")"
bash "$env_sh" start 2>/dev/null && fail "start accepted a process that already exited"
[[ -f .aoa/run/env.pid ]] && fail "a dead start was recorded"

# 4. A recorded pid whose start time no longer matches is someone else's: never signal it.
cd "$(repo "true")"
printf '%s\t%s\n' "$bystander" "Mon Jan  1 00:00:00 2024" > .aoa/run/env.pid
cp .aoa/run/env.pid .aoa/run/env.tree
bash "$env_sh" stop >/dev/null || true
bash "$env_sh" kill >/dev/null || true
kill -0 "$bystander" 2>/dev/null || fail "reused pid was signalled"

echo PASS
