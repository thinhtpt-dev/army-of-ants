# army-of-ants (`aoa`)

A bug-first CLI. When a PR is opened, `aoa predict` reads the diff plus a knowledge base (KB) about your services and files the bugs the change is likely to introduce: UI/UX, performance, gaps and edge cases, with extra weight on contracts between services. After the PR is merged and deployed, `aoa verify` has an agent run each bug's repro steps against the deployed services and records the verdict on the issue.

```
aoa kb sync                 mirror + index KB sources (local folders, git repos, closed bug issues)
aoa predict <PR>            PR diff + KB  -> claude -p -> 1 issue per bug + 1 summary comment on the PR
aoa verify  <PR>            merged PR     -> sandboxed claude -p + HTTP probe/Playwright on deployedUrl -> verdict per issue
```

## Requirements

- Node 20+ and pnpm
- [`gh`](https://cli.github.com) logged in with `repo` scope
- [Claude Code](https://docs.claude.com/claude-code) (`claude`) logged in (claude.ai login or `ANTHROPIC_API_KEY`); all LLM calls go through `claude -p` headless. Amazon Bedrock and Google Vertex auth are not supported in v1: aoa intentionally scrubs `AWS_*` and `GOOGLE_*` credentials from the claude child's environment (see [Security model](#security-model))
- For browser repro steps: `@playwright/mcp@0.0.86` (pinned) is fetched with `npx` on first use and runs Playwright's own Chromium build (not a system Chrome); install it with `npx -y @playwright/mcp@0.0.86 install-browser chromium`
- `aoa verify` runs the compiled HTTP probe (`dist/verify-http-probe-cli.js`), so run `pnpm build` before verifying

## Install

```bash
pnpm install
pnpm build
pnpm link --global   # exposes `aoa`; or run `node dist/cli.js`
```

## Configure: `army-of-ants.yml`

`aoa` reads `./army-of-ants.yml` (override with `-c <file>`). Each `deployedUrl` must be `http(s)` without credentials, and a git source `url` must not contain credentials (`https://user:token@…` or `https://token@…`); both are rejected at load. Authenticate git with `gh auth setup-git` or another git credential helper instead. Relative paths (`home`, local KB `path`, and a `claude.bin` that contains a `/`) resolve from the config file's folder; a bare `claude.bin` is looked up on `PATH`. See [`examples/aoa-demo.army-of-ants.yml`](examples/aoa-demo.army-of-ants.yml).

```yaml
home: ~/.army-of-ants/my-product     # KB mirror, vector DB and verify artifacts (default ~/.army-of-ants)
services:
  - name: api
    repo: my-org/shop                # PR repo used to map changed files to services
    path: api                        # optional sub-folder (monorepo)
    deployedUrl: https://api.staging.example.com
    description: Orders and pricing API
    integratesWith: [web]            # services that call it or that it calls
  - name: web
    repo: my-org/shop
    path: web
    deployedUrl: https://staging.example.com
    integratesWith: [api]
kb:
  sources:
    - { type: local, name: specs, path: ./docs, include: ["**/*.md"] }
    - { type: git, name: payments, url: https://github.com/my-org/payments.git, ref: main }
    - { type: issues, name: past-bugs, repo: my-org/shop, labels: [bug, bug-confirmed], limit: 200 }
predict:
  maxBugs: 8      # 1-8 bugs per PR
  topK: 12        # KB hits per query
  maxObvious: 2   # 0-8 "diff-visible" bugs kept per PR (see below)
claude:
  bin: claude
  # model: claude-sonnet-5-5
  timeoutMs: 600000
# issues:
#   repo: my-org/bugs  # optional central issues repo (default: each PR's own repo)
```

### Central issues repo

By default each predicted-bug issue is filed in the PR's own repo. Set `issues.repo: owner/name` to file every predicted-bug issue in one repo instead, for example when PRs come from several repos. Issue listing, create, edit, close, labels and verdict comments then go to that repo, and aoa creates its labels there. PR data, service mapping and the PR summary comment stay on the PR's repo. Across repos, the issue names the PR as `owner/repo#N`, the PR summary lists issues as `owner/issues-repo#n`, and log lines name issues the same way. An `issues`-type KB source (past incidents) can point at the central repo too.

Each issue's hidden marker identifies its PR. In the PR's own repo it is `<!-- aoa:bug pr=N fp=… -->`, as before, so renaming or transferring that repo keeps its issues matched. In a central repo the marker also stores the PR repo's name (`<!-- aoa:bug repo=owner/name pr=N fp=… -->`), so PRs with the same number in different repos never share issues. Because the name is stored, renaming or transferring a source repo orphans its issues in the central repo: aoa no longer matches them to the PR. To recover, edit each marker to the new `owner/name`, or re-predict the PR and close the old issues.

#### Switching to a central repo

Setting `issues.repo` applies to PRs predicted afterwards. Issues of PRs predicted before the switch stay in the PR's repo, where aoa no longer looks: `aoa verify` finds nothing to verify (it prints a warning naming both repos) and `aoa predict` files duplicates in the central repo. Before switching, verify (or finish) the open PRs, or move their issues with `gh issue transfer <n> <central owner/name> -R <PR owner/repo>` and then edit each moved issue's marker to add `repo=<PR owner/name>` (`<!-- aoa:bug repo=owner/name pr=N fp=… -->`).

## Commands

### `aoa kb sync`

Mirrors each source into `<home>/kb/<source>/`: local folders are copied, git repos are shallow-cloned and then fetched (if a git source's `url` changes, or an existing mirror's origin still holds credentials from an older config, its mirror is deleted and re-cloned; URL credentials are also redacted from logs as a second line of defence), and closed issues with the given labels are written as one markdown file each. Text files are split into ~60-line chunks, embedded locally with `Xenova/bge-small-en-v1.5` (transformers.js, downloads once) and stored in SQLite with `sqlite-vec` and FTS5. Only changed files are re-embedded, so a second run with no changes reports `indexed: 0`. A source removed from the config has its mirror folder deleted and its index rows dropped, so predict can no longer read it; anything else under `<home>/kb/` that is not a configured source is deleted too. If any source fails, the healthy ones are still indexed and the command exits non-zero, listing the failures.

`aoa kb search "<query>" -k 8` runs the same hybrid search (vector and keyword, merged by reciprocal rank fusion) that predict uses.

### `aoa predict <PR>`

`<PR>` is a URL or `owner/repo#123`. It maps changed files to services (integration context includes the services a touched service lists in `integratesWith` and the services that list a touched service in their own `integratesWith`), pulls KB hits for the PR title, files and changed identifiers, and asks Claude (Read/Grep/Glob confined to the KB mirror) for at most `maxBugs` bugs. Very large PRs whose full diff GitHub refuses (HTTP 406) are read as per-file patches instead.

The prompt tells the model that a code-review agent has already reviewed the diff, so the value is in bugs that need context beyond it: contract drift in consumers the PR did not touch, concurrency and interleaving across requests, caching and missing invalidation, retries and idempotency, boundary data that depends on real seed data, config or docs, repeats of past incidents, and cross-service timing. Besides the general KB hits it gets two sections:

- **Consumers of changed code outside this PR**: a plain text scan of the mirrored KB (`local` and `git` sources). Only the PR's changed files in the source that mirrors the PR's own repo are skipped; a file at the same path in another repo's source is a consumer. A git source's repo is derived from its `url` (`…/owner/name(.git)`); set `repo: owner/name` on a local (or git) source to say which repo it is a checkout of. A local source without `repo` may be the PR's own repo or a sub-folder of it (such as its `docs/`), so aoa fails closed: any of its files whose path ends with a changed path, or that a changed path ends with (`api-contract.md` vs the changed `docs/api-contract.md`), is treated as the PR's own file. It is neither scanned as a consumer nor counted as outside evidence. Set `repo` on local sources of other repos so their same-named files count. The scan looks for changed identifiers, the static part of changed HTTP routes (`/api/orders/:id` is searched as `/api/orders`) and object/response field names that appear on only one side of the diff. Up to 15 snippets of ±4 lines, about 8KB in total.
- **Past incidents**: hits from `issues`-type KB sources, from the general search plus one search per query filtered to those sources.

Every predicted bug carries `hiddenness` and `whyHidden`. Both are required in the model's output schema and optional in the issue body, so issues filed by earlier versions still parse:

- `hiddenness: "needs-context"`: seeing the bug needs something outside the diff. Its `evidence` must cite at least one file that resolves to a real file in the KB mirror and is not one of the PR's changed files; otherwise aoa downgrades it to `diff-visible`. A citation may be KB-rooted (`web/src/api/orders.ts:12`, where only the PR repo's own source, or a local source without `repo`, can hold changed files), absolute under the KB mirror (including its resolved and `~/` spellings), or repo-relative to a mirrored source. Paths with `..` never count. KB hits are shown to the model with their KB-rooted path (`<source>/<path in source>`, as search returns it) so the paths it copies resolve. Line suffixes such as `:42`, ` L42`, ` lines 10-20` and `, line 42` are ignored, an entry may hold several paths, and free text or paths that resolve nowhere count as no evidence.
- `hiddenness: "diff-visible"`: a diff-only reviewer could spot it. `needs-context` bugs are ordered first, and at most `predict.maxObvious` (default 2) `diff-visible` bugs are kept; the dropped ones are logged. The `maxBugs` cap applies after that.
- `whyHidden`: why a reviewer reading only the diff would miss it, shown in the issue under "Why a diff-only review misses this".

The prompt requires each bug to cite a diff line or KB file and carry executable repro steps. For concurrency, an http step's `action` may read `PARALLEL xN <METHOD> <body>` (N identical requests at once); for time or cache bugs, the steps form a sequence with the observation in the later step. The schema only checks that evidence and repro steps are present. It then:

- creates one issue per bug in the PR's repo (or `issues.repo`, see [Central issues repo](#central-issues-repo)), labelled `bug-first`, `predicted` and `type:<ui-ux|performance|gap|edge-case>`. The issue body holds the full bug as JSON for `verify`;
- posts or updates one summary comment on the PR. Only a marker comment whose author login equals aoa's own login exactly is ever edited. That login comes from `AOA_GITHUB_LOGIN` if set, else `gh api user`. App tokens (the Actions `GITHUB_TOKEN` or a custom GitHub App), which `gh api user` refuses, must set `AOA_GITHUB_LOGIN` to their exact login (e.g. `github-actions[bot]` or `my-app[bot]`); otherwise predict and verify stop before their first GitHub write (predict also before the model run). Earlier builds assumed `github-actions[bot]` inside Actions; such workflows now need `AOA_GITHUB_LOGIN: github-actions[bot]`.

Re-running is safe: all `bug-first` issues are paged through (no fixed cap), and those already filed for the PR are passed to the model, which links repeats to them, so they are updated rather than duplicated. If a repeat's type changed, its old `type:*` label is replaced; `type:*` labels that are not aoa bug types are left alone. If the model links two bugs to the same issue, the second is dropped with a warning. Run at most one predict per PR at a time (e.g. a CI concurrency group); concurrent runs can file duplicates. A verdict already recorded is kept. `--dry-run` prints the bugs without writing to GitHub.

### `aoa verify <PR>`

Requires the PR to be merged (`--allow-unmerged` overrides this). Before touching any issue, a preflight checks that every `deployedUrl` answers (any HTTP response within 10s), that the compiled HTTP probe starts, and, if a pending bug has a browser step, that the pinned Playwright MCP runs and its Chromium build is installed. If any check fails, aoa prints what failed and exits non-zero without writing to GitHub.

For each issue still labelled `predicted`, a sandboxed Claude then runs the repro steps against the services' `deployedUrl`: HTTP steps through aoa's HTTP probe, browser steps through Playwright MCP. Each issue gets one run; invalid output is not retried, because a retry would re-run state-changing steps. Evidence goes to `<home>/artifacts/<owner>-<repo>-<pr>/<issue>/`, which is emptied before the run. The artifact list in the comment is computed by aoa, not taken from the model: the `probe-NNN.json` exchanges the probe recorded in its `manifest.jsonl`, plus every file in the `playwright/` sub-folder. Playwright tools accept a model-chosen filename, so names under `playwright/` are not proof of what they contain. The model returns a verdict:

| Verdict | Issue |
|---|---|
| reproduced | `bug-confirmed`, stays open, comment with observations and artifact names |
| not-reproduced | `bug-not-reproduced`, closed with a comment |
| inconclusive (returned by the model) | `needs-human`, stays open |

The HTTP probe the verifier runs is `node <aoa>/dist/verify-http-probe-cli.js <METHOD> <path-or-url> [--service <name>] [--header "K: V"]... [--json '<JSON>'] [--repeat N] [--parallel]`. `--repeat N` (1-20) sends N copies of the request one after another; with `--parallel` (which needs N >= 2) they are sent at the same time. It prints each copy's status, a compact set of headers (`Location`, `ETag`, `Age`, `Cache-Control`, `Retry-After`, `X-RateLimit-*`, `Content-Type` and similar) and a body summary, plus a status tally. It saves every exchange as its own `probe-NNN.json` and exits 1 if any copy failed at the network level. The output is capped at about 20K characters; the status tally always covers every copy. No new sequential copy starts after 65s, so with the 30s per-request timeout a command ends within about 95s. Repro steps written as `PARALLEL xN …` are run as one `--repeat N --parallel` command. The origin lock and the other probe checks apply to every copy.

GitHub is updated in the order comment, then labels (verdict added, `predicted` removed), then close. The issue keeps `predicted` in two cases. The first is a verifier failure: claude missing or logged out, a non-zero exit, a timeout, invalid output, or the model reporting `toolingFailure` (its probe or browser could not run, as opposed to the app misbehaving). In that case nothing is written to the issue. The second is a GitHub update that fails before the labels change. Here the verdict comment may already be posted, and the next run edits aoa's own verdict comment instead of adding another. In both cases the remaining issues are still verified, the PR summary is refreshed with what succeeded, and `aoa verify` exits non-zero listing the failures. Re-run it after fixing the cause. An issue labelled `bug-not-reproduced` that is still open (its close failed) is closed by the next `aoa verify` without another model run, unless someone reopened it after that verdict, which aoa respects (it logs the skip). A re-verify after the reopen replaces the old verdict label, so only a fresh not-reproduced verdict makes it closable again; an issue labelled `bug-confirmed` or `needs-human` is never auto-closed.

Repro steps run against the real environment and may create data there, so point `deployedUrl` at staging or local, never at production.

## Claude Code skills

`skills/` holds four Claude Code skills that drive `aoa` end to end. Install them with `scripts/install-skills.sh` (symlinks into `${CLAUDE_CONFIG_DIR:-~/.claude}/skills`; `--force` replaces a foreign link of the same name, `--uninstall` removes only this repo's links).

| Skill | What it does |
|---|---|
| `aoa-setup` | Scans a repo into `army-of-ants.yml`, checks prerequisites in one batch, records `.aoa/skill-env.yml` (the `aoa` command, the env `start` command, `reportsDir`) and runs `kb sync` |
| `aoa-predict` | Runs `aoa predict` on a PR, then triages each filed issue's repro steps; unsafe or out-of-scope steps move the issue from `predicted` to `needs-human` so verify skips it |
| `aoa-verify` | Re-triages what is queued, brings up the merged code (starts `start` in its own process group, or checks a running env with `deployedSha` or the user), runs `aoa verify`, stops what it started and writes a report with verdicts read from GitHub labels |
| `aoa-atoz` | The whole loop for one PR across two calls: `/aoa-atoz owner/repo#42` predicts and records `.aoa/state/<owner>__<repo>__<n>.json`; the same call after the merge verifies and writes the report. Fixing confirmed bugs is left to you |

`.aoa/` lives at the target repo root and ignores itself (`.aoa/.gitignore` is `*`). The skills never commit: they leave `army-of-ants.yml`, `.aoa/` and the verify reports in `reportsDir` (default `plans/reports`) as untracked files for you to keep or drop.

## Security model

PR titles, bodies and diffs, and mirrored issue bodies are untrusted text that reaches the model, and the predicted repro steps verify executes are derived from it. The operator's machine holds credentials (`gh` token, cloud credentials). aoa therefore runs every `claude -p` call like this:

- `--permission-mode dontAsk`: anything not pre-allowed is denied, with no prompt. No user or project settings are loaded (`--setting-sources ""`) and only aoa's MCP config is used (`--strict-mcp-config`).
- Scrubbed environment: the child gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `TERM`, `NODE_EXTRA_CA_CERTS`, `CLAUDE_CONFIG_DIR`, the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), `ANTHROPIC_*`, `CLAUDE_CODE_*` and the `AOA_*` variables the probe needs. `SHELL` is forced to `/bin/sh` so Bash calls do not source your shell rc files. `GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `GOOGLE_*` and everything else are dropped. Because cloud credentials would be reachable by the model's Bash and MCP children, Bedrock and Vertex auth are deliberately not supported in v1.
- Process group: claude runs in its own process group. A timeout kills the whole group, including Playwright and Chromium. After a normal exit, anything left in the group gets SIGTERM, then SIGKILL 3s later. On Ctrl-C, SIGTERM or SIGHUP, aoa kills running groups and removes its temp dirs before exiting with 130, 143 or 129.
- predict: only `Read`, `Grep` and `Glob`, with the working directory set to the KB mirror (an empty temp dir if there is none). Reads outside it, including through symlinks, are denied. Everything inside it is readable, including git mirrors' `.git/config`, which is why credentials are not allowed in git source URLs.
- verify: no Read, Write or Edit tools. Bash is allowed for exactly one command prefix, `node <aoa>/dist/verify-http-probe-cli.js`. Compound commands, pipes, redirects, `curl` and `cat` are denied. The probe only accepts `http(s)` URLs on the configured `deployedUrl` origins, rejects `@file` arguments, follows redirects only within those origins, times out after 30s per request, and sends at most 20 copies per command (`--repeat`). If aoa's install path contains spaces, the probe is exposed through a symlink in a temp dir so the rule needs no quoting.
- Playwright MCP is pinned (`@playwright/mcp@0.0.86`) and runs headless and isolated. Its working directory and output dir are the issue's `playwright/` artifact sub-folder, so Playwright writes files only there, away from the probe files and manifest. `--allowed-origins` is set to the deployed origins, and `file://` is blocked. Only a curated tool list is allowed. `browser_run_code_unsafe`, `browser_file_upload` and `browser_drop` are denied. Playwright documents `--allowed-origins` as not being a hard security boundary, so a page on an allowed origin could still redirect the browser elsewhere.

What this does not protect against: the verifier can still send arbitrary requests to your deployed services, so repro steps can create or change data there. A prompt-injected PR can also steer a verdict (for example, closing a real bug as not-reproduced) or the content of predicted issues. Run verify only against staging or local environments, and review predicted repro steps for untrusted PRs before verifying them.

## Development

```bash
pnpm test          # vitest (no network); AOA_REAL_EMBED=1 also runs the real-embedding smoke test
pnpm typecheck
pnpm dev -- predict owner/repo#1 --dry-run
```

Layout: `src/kb/` (mirror, chunk, embed, index, search), `src/github/` (`gh` wrappers, issue body format, PR summary), `src/llm/` (`claude -p` runner, env scrubbing, verify sandbox, prompts), `src/probe/` + `src/verify-http-probe-cli.ts` (the verifier's HTTP probe), `src/predict.ts`, `src/verify.ts` + `src/verify-issues-sequentially.ts` (verdict state machine), `src/types.ts` (shared zod schemas).
