#!/usr/bin/env bash
# Exercises aoa-env.sh end to end in a temp repo: a start whose child leaves the process
# group and ignores TERM, a bystander process that must survive, and a reused pid that
# must never be signalled. Needs python3, curl and a free port 4599. Exits non-zero on failure.
set -euo pipefail
env_sh="$(cd "$(dirname "$0")/.." && pwd)/aoa-env.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }
work=$(mktemp -d); cd "$work"; mkdir -p .aoa/run
cat > .aoa/run/start.sh <<'AOA_START'
python3 -c 'import os,signal,time,subprocess; os.setpgid(0,0); signal.signal(signal.SIGTERM, signal.SIG_IGN); subprocess.Popen(["python3","-c","import time; time.sleep(320)"]); time.sleep(321)' &
exec python3 -m http.server 4599
AOA_START
python3 -c 'import time; time.sleep(322)' & bystander=$!

bash "$env_sh" start
curl -s -o /dev/null --max-time 5 --retry 20 --retry-delay 1 --retry-connrefused --retry-max-time 20 http://127.0.0.1:4599 || fail "server never answered"
bash "$env_sh" check || fail "check failed on a healthy start"
bash "$env_sh" stop
bash "$env_sh" kill || fail "kill left survivors"
pgrep -f "time.sleep\(32[01]\)" >/dev/null && fail "started processes survived"
kill -0 "$bystander" 2>/dev/null || fail "bystander was killed"
[[ -f .aoa/run/env.pid ]] && fail "run files not cleared"

# A recorded pid whose start time no longer matches is someone else's: never signal it.
printf '%s\t%s\n' "$bystander" "Mon Jan  1 00:00:00 2024" > .aoa/run/env.pid
cp .aoa/run/env.pid .aoa/run/env.tree
bash "$env_sh" stop >/dev/null; bash "$env_sh" kill >/dev/null
kill -0 "$bystander" 2>/dev/null || fail "reused pid was signalled"
bash "$env_sh" check 2>/dev/null && fail "check passed although the start had exited"

kill "$bystander"; rm -rf "$work"
echo PASS
