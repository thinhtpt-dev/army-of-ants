---
name: aoa-verify
description: "Verify a merged PR's predicted bugs with aoa verify: make sure the target environment is up (start local dev when configured), run the sandboxed verifier, report each verdict with its evidence, and stop anything it started. Not for filing predictions (aoa-predict) or setup (aoa-setup)."
when_to_use: "Invoke after a PR with aoa-predicted issues is merged and deployed (or running locally), e.g. 'verify the predicted bugs of PR 42'."
argument-hint: "<PR url | owner/repo#n> [--dry-run]"
metadata:
  version: "1.0.0"
---

# aoa-verify

Outcome: every issue of the PR still labelled `predicted` gets a verdict on GitHub
(`bug-confirmed` open, `bug-not-reproduced` closed, `needs-human` open) with evidence,
a report file lists the verdicts, and no process this skill started is left running.

Needs `army-of-ants.yml` and `.aoa/skill-env.yml` at the repo root (`aoa-setup` creates
them). `<aoa>` below means the `aoa` command from `skill-env.yml`.

## Authority

- `aoa verify` sends real requests and browser actions to every `deployedUrl` and may
  create data there. Run it only when those URLs are local or staging. If a
  `deployedUrl` looks like production, stop and ask.
- It comments on, relabels and closes the PR's aoa issues and edits the PR summary.
  `--dry-run` writes nothing to GitHub.
- Start only the `start` command from `skill-env.yml`; stop only processes you started.

## 1. Environment up

Read the `deployedUrl`s from `army-of-ants.yml`. If they all answer
(`curl -s -o /dev/null --max-time 5 <url>` gets any HTTP status), use them as they are.

Otherwise, when `start` is set, check out the merged code first: the repo must be on the
PR's base branch, pulled, with no local changes (`git status --porcelain` empty;
otherwise stop and ask). Then start it in its own process group so the whole tree can be
stopped, and keep a log:

```bash
mkdir -p .aoa/run
set -m; nohup <start> > .aoa/run/env.log 2>&1 & echo $! > .aoa/run/env.pid
```

Poll the `deployedUrl`s every 2 seconds, up to 90 seconds. If they never answer, show
the tail of `.aoa/run/env.log`, stop the group, and report the environment as the
blocker. With no `start` and unreachable URLs, report that the deployment is down.

## 2. Verify

Run `<aoa> -c <repo>/army-of-ants.yml verify <PR>` from the repo root (add
`--allow-unmerged` only when the user asked). Each issue costs one claude run, roughly
$0.10 to $0.30. aoa's own preflight checks the URLs, its HTTP probe and Playwright before
any GitHub write; a preflight failure means nothing was touched, so fix the cause it
names and rerun. A non-zero exit after preflight lists the issues that kept `predicted`;
they are safe to rerun once the cause is fixed. Never retry in a loop: a retry re-runs
state-changing repro steps.

## 3. Stop what you started

If `.aoa/run/env.pid` exists from this run:
`kill -TERM -- -$(cat .aoa/run/env.pid)`, wait up to 5 seconds, then `kill -KILL` the
group if it is still alive, and delete the pid file. Confirm the ports are free
(`lsof -nP -iTCP:<port> -sTCP:LISTEN` prints nothing). Do this even when verify failed.

## 4. Report

Write `<reportsDir>/<YYMMDD-HHMM>-aoa-verify-<repo>-pr<n>.md` (`reportsDir` from
`skill-env.yml`; default `plans/reports/` if it exists, else `.aoa/reports/`) with:
the PR and its merge commit, the environment used, one row per issue (number, title,
verdict, one-line evidence summary, artifact folder
`<aoa home>/artifacts/<owner>-<repo>-<n>/<issue>/`), any issue that kept `predicted` with
its reason, and the cleanup result. Use issue numbers and file names, never tokens or
full request bodies with secrets.

## Done

Done means `aoa verify` exited 0, the report exists, and the started environment is
stopped with its ports free. A partial run (non-zero exit, env never came up) is reported
as partial with the failing issues and the fix to try.
