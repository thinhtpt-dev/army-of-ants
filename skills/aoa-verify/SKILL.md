---
name: aoa-verify
description: "Verify a merged PR's predicted bugs with aoa verify: triage what is queued, make sure the target environment runs the merged code (start local dev when configured), run the sandboxed verifier, report each verdict with its evidence, and stop anything it started. Not for filing predictions (aoa-predict) or setup (aoa-setup)."
when_to_use: "Invoke after a PR with aoa-predicted issues is merged and deployed (or running locally), e.g. 'verify the predicted bugs of PR 42'."
argument-hint: "<PR url | owner/repo#n> [--dry-run]"
compatibility: "macOS and Linux: bash, ps, pgrep, lsof, curl, git, gh"
metadata:
  version: "1.3.3"
---

# aoa-verify

Outcome: every issue of the merged PR still labelled `predicted` is triaged, then gets a
verdict on GitHub (`bug-confirmed` open, `bug-not-reproduced` closed, `needs-human` open)
from an environment proven to run the merged code; a report file lists the verdicts, and
no process this skill started is left running.

Needs `army-of-ants.yml` and `.aoa/skill-env.yml` at the repo root (`aoa-setup` creates
them). `<aoa>` below means the `aoa` command from `skill-env.yml`. PR facts come from
`gh pr view <n> -R <owner/repo> --json baseRefName,mergeCommit --jq '.baseRefName, .mergeCommit.oid'`.
An unmerged PR has no merge commit to prove, so this skill does not verify it; the raw
CLI's `--allow-unmerged` is the user's own call.

## Authority

- `aoa verify` sends real requests and browser actions to every `deployedUrl` and may
  create data there. Run it only when those URLs are local or staging. If a
  `deployedUrl` looks like production, stop and ask.
- It comments on, relabels and closes the PR's aoa issues and edits the PR summary.
- `--dry-run` writes nothing to GitHub, so triage only classifies (no comment, no
  label). aoa has no per-issue filter, so if triage would move any issue out, do not run
  `aoa verify --dry-run` at all: it would execute those steps. Report the would-be moves.
- Start only the `start` command from `skill-env.yml`; stop only processes you started,
  never by port.

## 0. Lock

One environment and its ports serve every checkout of the repo, worktrees included, so
take the repo's verify lock in git's shared directory:
`mkdir "$(git rev-parse --git-common-dir)/aoa-verify.lock"` (no `-p`, so it fails when the
lock exists). If it exists, another verify is running: stop and say so (offer to remove
it only when no `aoa verify` and no started environment is running). Remove the lock at
the end, whatever the outcome, including when you stop to ask; when the user's answer
resumes the work, take it again.

## 1. Triage gate

Do `aoa-predict`'s section 2 (triage) on the PR. Issues can reach verify's queue without
it (predict run by CI or the raw CLI, a re-predict after the last triage), and triage is
the only control on what the steps do.

If no issue of the PR keeps `predicted`, skip the environment: run `aoa verify` alone,
which then needs no environment and only closes not-reproduced issues whose close failed
in an earlier run, and go to the report.

## 2. Environment on the merged code

A verdict from old code can close a real bug, so the environment must provably include
`mergeCommit`. Mark a URL as answering when `curl -s -o /dev/null --max-time 10 <url>`
gets any HTTP status.

- **Some or all URLs answer and `skill-env.yml` has `deployedSha`** (a command printing
  the commit the environment runs): use them when every URL answers and
  `git merge-base --is-ancestor <mergeCommit> <that sha>` succeeds after a `git fetch`;
  otherwise report that the deploy is down or behind and stop.
- **Some or all URLs answer, no `deployedSha`**: something you did not start is serving
  them, possibly old code. Stop and ask the user to confirm it runs `<mergeCommit>`, or to
  stop it so you can start the merged code. Never start `start` next to it: dev servers
  move to a free port and the old one keeps answering.
- **All URLs down, `start` set**: if `start` publishes its ports through a container
  runtime (`docker run -p`, `docker compose up`, foreground or detached), do not run it:
  the runtime's forwarder owns those ports, so step 5's check can never prove them, and
  such environments need `deployedSha` (report that the deployment is down until one is
  set). Otherwise start the merged code:
  1. Tracked files must be clean: `git status --porcelain --untracked-files=no` prints
     nothing, otherwise stop and ask.
  2. Record the current branch (`git rev-parse --abbrev-ref HEAD`, or the sha when it
     prints `HEAD`). Then `git checkout <baseRefName> && git pull --ff-only origin <baseRefName>`
     and check `git merge-base --is-ancestor <mergeCommit> HEAD`. If the checkout fails
     (the base branch is in another worktree, or an untracked `army-of-ants.yml` would be
     overwritten by a committed one), stop and ask.
  3. Check the binary `start` uses is on PATH (`command -v pnpm` for `pnpm dev`); `start`
     runs with the user's PATH, unlike the absolute `aoa` command.
  4. Start it with this skill's `scripts/aoa-env.sh` (run from the repo root; it puts
     `start` in its own process group, logs to `.aoa/run/env.log`, and records every
     process it starts by pid and start time). The quoted heredoc keeps any quotes or `&&`
     in `start` intact:

     ```bash
     mkdir -p .aoa/run && { [ -f .aoa/.gitignore ] || echo '*' > .aoa/.gitignore; }
     cat > .aoa/run/start.sh <<'AOA_START'
     <start>
     AOA_START
     bash <skill dir>/scripts/aoa-env.sh start
     ```

     If it says `env.pid` exists, an earlier run left an environment: do section 4 first.
     If it says the start exited immediately, show `.aoa/run/env.log` and stop.
  5. Wait for each `deployedUrl` with curl's own retry, not a sleep loop:
     `curl -s -o /dev/null --max-time 5 --retry 45 --retry-delay 2 --retry-connrefused --retry-max-time 90 <url>`,
     then run `aoa-env.sh check <port>...` with every local `deployedUrl` port. It passes
     only when the started process is alive, its log shows no port conflict, and every
     listener on each port is that process or one of its descendants (Turborepo tasks
     count; they keep their parent). lsof only sees your own user's processes, so a
     listener owned by root or another user goes unseen. That is the proof the merged code answers. If a URL never
     answers or the check fails, show the tail of `.aoa/run/env.log`, do section 4
     (stop), and report the environment as the blocker.
- **All URLs down, no `start`**: report that the deployment is down.

## 3. Verify

Run `<aoa> -c <repo>/army-of-ants.yml verify <PR>` from the repo root. Each issue is one
claude run of up to 10 minutes, roughly $0.10 to $0.30: run it in the background and wait
for it to exit, so the shell tool's timeout cannot kill it mid-issue. aoa's preflight
checks the URLs, its HTTP probe and Playwright before any GitHub write; a preflight
failure means nothing was touched, so fix the cause it names and rerun. A non-zero exit
after preflight leaves the failed issues on `predicted`; they are safe to rerun once the
cause is fixed. Never retry in a loop: a retry re-runs state-changing repro steps.

## 4. Stop what you started

Do this even when verify failed. Run `aoa-env.sh stop`: it sends TERM to the started
group and to every recorded descendant that is still the same process (pid and start
time, so a reused pid is never touched), and clears the run files when everything is
gone. If it prints `still alive`, run `aoa-env.sh kill` in a separate, later command. Confirm the ports are free (`lsof -nP -iTCP:<port> -sTCP:LISTEN` prints
nothing); a listener left over (a child that left the process tree) is reported with
its pid and command for the user to stop, not killed. Then check out the branch recorded
in step 2.

## 5. Report

Write `<reportsDir>/<YYMMDD-HHMM>-aoa-verify-<repo>-pr<n>.md`, stamped with local time
when the report is written. `reportsDir` comes from `skill-env.yml`, default
`plans/reports/`; create it if missing. A `reportsDir` under `.aoa/` stays local, since
`.aoa/` is git-ignored; say so in your answer.

Take verdicts from GitHub, not from this run's output, so issues verified by an earlier
run are not lost: list `<issues repo>` (`issues.repo` from `army-of-ants.yml`, or else the
PR's repo) as in triage but with no `predicted` filter and
`--json number,title,labels,state,body`, keep the PR's issues by the same marker rule as
triage (`repo=<owner/repo> pr=<n>`, or `pr=<n>` without a repo only when `<issues repo>`
is the PR's own repo), and map `bug-confirmed` to reproduced,
`bug-not-reproduced` to not-reproduced, `needs-human` to inconclusive, or to skipped by
triage when its triage comment says so. An issue that still has `predicted` has no
verdict yet, whatever older label it carries. The report holds:

- the PR and its merge commit, and the environment used with how its code was proven;
- one row per issue: number, title, verdict, one-line evidence summary, artifact folder
  `<aoa home>/artifacts/<owner>-<repo>-<n>/<issue>/`;
- any issue that kept `predicted`, and any `bug-not-reproduced` issue still open, with
  the reason;
- **Other observations**: defects the verifier noticed outside the predicted bugs (from
  `aoa verify` output and the verdict comments), listed for the user to triage, never
  filed automatically;
- the cleanup result;
- an optional **Next** section that a caller such as `aoa-atoz` fills.

Use issue numbers and file names, never tokens or full request bodies with secrets.

## Done

Done means `aoa verify` exited 0, the report exists, the started environment is stopped
with its ports free, the original branch is checked out, and the lock is gone. A partial
run (non-zero exit, env never came up or not proven current) is reported as partial with
the failing issues and the fix to try. A dry run is done when the report lists the
triage classification and, if it ran, the dry-run verdicts.
