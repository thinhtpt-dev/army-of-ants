---
name: aoa-atoz
description: "Take one PR through aoa's bug-first loop end to end across two invocations: run 1 predicts and triages bugs and records state; run 2, after merge, verifies on the environment and writes the report. Each call reads the PR's state file and does the next due step. Not for a single step on its own (aoa-predict, aoa-verify) or setup alone (aoa-setup)."
when_to_use: "Invoke with a PR when the user wants the whole predict-then-verify loop handled, e.g. 'aoa-atoz owner/repo#42', and again with the same PR after it merges."
argument-hint: "<PR url | owner/repo#n> [--reverify]"
metadata:
  version: "1.0.0"
  workflow:
    composes: [aoa-setup, aoa-predict, aoa-verify]
---

# aoa-atoz

Outcome: one call moves the PR to its next stage and stops cleanly. After run 1 the PR
has triaged predicted issues and the state says `predicted`; after the merge, run 2
leaves verdicts on GitHub, a report file, a stopped environment, and state `verified`.
No background process waits for the merge; the user (or their CI) calls this again.

Fixing confirmed bugs is out of scope: list them in the report for the user to route.

## State file

`.aoa/state/<owner>-<repo>-<n>.json` at the repo root (create `.aoa/.gitignore` with `*`
if missing). Read it first, write it last, and write it only after the step succeeded,
so a failed run leaves the previous stage intact and can simply be repeated.

```json
{
  "pr": "owner/repo#42",
  "stage": "predicted",
  "headSha": "<PR head commit at predict time>",
  "predictedAt": "2026-12-02T09:30:00+0700",
  "issues": [{ "number": 51, "title": "...", "triage": "verify", "verdict": "reproduced" },
             { "number": 52, "title": "...", "triage": "needs-human: deletes all orders", "verdict": null }],
  "verifiedAt": null,
  "report": null
}
```

Keep only numbers, titles, short reasons and paths in it; never tokens or URLs with
credentials.

## Decide the step

Get the PR's state once. gh reads `owner/repo#n` as a branch name, so split it:
`gh pr view <n> -R <owner/repo> --json state,mergedAt,headRefOid,baseRefName,mergeCommit`
(a full PR URL works as is).

| State file | PR | Step |
|---|---|---|
| missing | open | **Run 1** |
| `predicted` | open, same `headSha` | Nothing due: say it waits for the merge, list the triaged issues, stop |
| `predicted` | open, new commits | **Run 1** again (re-predict updates issues instead of duplicating) |
| `predicted` | merged | **Run 2** |
| missing | merged | Ask: predicting after the merge cannot steer review; offer run 1 then run 2 |
| `verified` | any | Show the report path; with `--reverify`, do **Run 2** again |
| any | closed, not merged | Stop: nothing to verify; offer to delete the state file |

## Run 1: predict

1. Without `army-of-ants.yml` or `.aoa/skill-env.yml` at the repo root, do `aoa-setup`
   first and continue only if it finished with no gap.
2. Skip if aoa-setup ran in this call. Otherwise sync the KB when `<home>/kb.db`
   (`home` from `army-of-ants.yml`) is missing or older than the default branch's last
   commit on GitHub. Compare epoch seconds: `stat -f %m <home>/kb.db` (Linux:
   `stat -c %Y`) against
   `gh api repos/<owner>/<repo>/commits/$(gh repo view <owner/repo> --json defaultBranchRef --jq .defaultBranchRef.name) --jq .commit.committer.date`
   converted with `TZ=UTC date -j -f %Y-%m-%dT%H:%M:%SZ <date> +%s` (Linux: `date -d <date> +%s`).
   Sync with `<aoa> -c army-of-ants.yml kb sync`, which is incremental. `<aoa>` is the
   `aoa` command from `.aoa/skill-env.yml`.
3. Do `aoa-predict` on the PR, including its triage.
4. Write the state with `stage: predicted`, the PR's current `headRefOid`, `predictedAt`
   as the time predict exited (`date +%Y-%m-%dT%H:%M:%S%z`, offset like `+0700`), and
   each issue with its triage result and `verdict: null`.
5. Show aoa-predict's issue table, the PR summary comment link and the state file path,
   and say the next step is the same command after the merge.

## Run 2: verify

1. Do `aoa-verify` on the PR: environment up on the merged code, `aoa verify`, stop the
   environment, write its report.
2. Fill that report's **Next** section: confirmed bugs to fix (with links),
   `needs-human` issues awaiting a person, and the other observations worth filing.
3. Only if `aoa verify` exited 0, update the state: `stage: verified`, `verifiedAt` as the
   time verify exited (same format as `predictedAt`), the report path, and each issue's
   `verdict` (`reproduced`, `not-reproduced` or `inconclusive`). Otherwise keep `predicted`, report the failing issues and the
   fix; the next call retries just those, because a recorded verdict removes
   `predicted` from its issue.

## Stop and ask only when

- a `deployedUrl` looks like production;
- the working tree has local changes that run 2 would need to switch away from;
- a step needs a login, an install or a credential the user has not provided;
- a failure stays unexplained after reading aoa's stderr and the environment log.

## Done

Run 1 is done when predict exited 0, every filed issue has a triage result, and the state
file says `predicted` with the current head commit. Run 2 is done when verify exited 0,
the report exists, the environment is stopped with its ports free, and the state says
`verified`. Anything less is reported as partial with the stage the file still holds.
