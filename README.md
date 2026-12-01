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
- [Claude Code](https://docs.claude.com/claude-code) (`claude`) logged in; all LLM calls go through `claude -p` headless, so no Anthropic API key is needed
- For browser repro steps: `@playwright/mcp@0.0.86` (pinned) is fetched with `npx` on first use; install its browser with `npx -y -p @playwright/mcp@0.0.86 playwright install chromium`
- `aoa verify` runs the compiled HTTP probe (`dist/verify-http-probe-cli.js`), so run `pnpm build` before verifying

## Install

```bash
pnpm install
pnpm build
pnpm link --global   # exposes `aoa`; or run `node dist/cli.js`
```

## Configure: `army-of-ants.yml`

`aoa` reads `./army-of-ants.yml` (override with `-c <file>`). Relative paths (`home`, local KB `path`, and a `claude.bin` that contains a `/`) resolve from the config file's folder; a bare `claude.bin` is looked up on `PATH`. See [`examples/aoa-demo.army-of-ants.yml`](examples/aoa-demo.army-of-ants.yml).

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
claude:
  bin: claude
  # model: claude-sonnet-5-5
  timeoutMs: 600000
```

## Commands

### `aoa kb sync`

Mirrors each source into `<home>/kb/<source>/`: local folders are copied, git repos are shallow-cloned and then fetched (if a git source's `url` changes, its mirror is deleted and re-cloned; credentials in URLs are redacted from logs), and closed issues with the given labels are written as one markdown file each. Text files are split into ~60-line chunks, embedded locally with `Xenova/bge-small-en-v1.5` (transformers.js, downloads once) and stored in SQLite with `sqlite-vec` and FTS5. Only changed files are re-embedded, so a second run with no changes reports `indexed: 0`. If any source fails, the healthy ones are still indexed and the command exits non-zero, listing the failures.

`aoa kb search "<query>" -k 8` runs the same hybrid search (vector and keyword, merged by reciprocal rank fusion) that predict uses.

### `aoa predict <PR>`

`<PR>` is a URL or `owner/repo#123`. It maps changed files to services, pulls KB hits for the PR title, files and changed identifiers, and asks Claude (Read/Grep/Glob confined to the KB mirror) for at most `maxBugs` bugs. The prompt requires each bug to cite a diff line or KB file and carry executable repro steps; the schema only checks that evidence and repro steps are present. Very large PRs whose full diff GitHub refuses (HTTP 406) are read as per-file patches instead. It then:

- creates one issue per bug in the PR's repo, labelled `bug-first`, `predicted` and `type:<ui-ux|performance|gap|edge-case>`. The issue body holds the full bug as JSON for `verify`;
- posts or updates one summary comment on the PR (only a comment authored by the same `gh` account is ever edited).

Re-running is safe: all `bug-first` issues are paged through (no fixed cap), and those already filed for the PR are passed to the model, which links repeats to them, so they are updated rather than duplicated. Run at most one predict per PR at a time (e.g. a CI concurrency group); concurrent runs can file duplicates. A verdict already recorded is kept. `--dry-run` prints the bugs without writing to GitHub.

### `aoa verify <PR>`

Requires the PR to be merged (`--allow-unmerged` overrides this). For each issue still labelled `predicted`, a sandboxed Claude runs the repro steps against the services' `deployedUrl`: HTTP steps through aoa's HTTP probe, browser steps through Playwright MCP. Evidence is captured automatically under `<home>/artifacts/<owner>-<repo>-<pr>/<issue>/` (one `probe-NNN.json` per HTTP exchange plus Playwright output); the artifact list in the comment is what aoa finds in that folder, not what the model claims. The model returns a verdict:

| Verdict | Issue |
|---|---|
| reproduced | `bug-confirmed`, stays open, comment with observations and artifact names |
| not-reproduced | `bug-not-reproduced`, closed with a comment |
| inconclusive (returned by the model) | `needs-human`, stays open |

GitHub is updated in the order comment, then labels (verdict added, `predicted` removed), then close. If the verifier itself fails (claude missing or logged out, non-zero exit, timeout, invalid output after one retry) or a GitHub update fails before the labels change, the issue keeps `predicted` and nothing else changes; the remaining issues are still verified, the PR summary is refreshed with what succeeded, and `aoa verify` exits non-zero listing the failures. Re-run it after fixing the cause.

Repro steps run against the real environment and may create data there, so point `deployedUrl` at staging or local, never at production.

## Security model

PR titles, bodies and diffs, and mirrored issue bodies are untrusted text that reaches the model, and the predicted repro steps verify executes are derived from it. The operator's machine holds credentials (`gh` token, cloud credentials). aoa therefore runs every `claude -p` call like this:

- `--permission-mode dontAsk`: anything not pre-allowed is denied, with no prompt. No user or project settings are loaded (`--setting-sources ""`) and only aoa's MCP config is used (`--strict-mcp-config`).
- Scrubbed environment: the child gets only `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, `TERM`, `NODE_EXTRA_CA_CERTS`, `CLAUDE_CONFIG_DIR`, the proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), `ANTHROPIC_*`, `CLAUDE_CODE_*` and the `AOA_*` variables the probe needs. `SHELL` is forced to `/bin/sh` so Bash calls do not source your shell rc files. `GH_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `GOOGLE_*` and everything else are dropped.
- Process group: claude runs in its own process group, and a timeout (or Ctrl-C) kills the whole group, including Playwright and Chromium.
- predict: only `Read`, `Grep` and `Glob`, with the working directory set to the KB mirror (an empty temp dir if there is none). Reads outside it, including through symlinks, are denied.
- verify: no Read, Write or Edit tools. Bash is allowed for exactly one command prefix, `node <aoa>/dist/verify-http-probe-cli.js`. Compound commands, pipes, redirects, `curl` and `cat` are denied. The probe only accepts `http(s)` URLs on the configured `deployedUrl` origins, rejects `@file` arguments, follows redirects only within those origins, and times out after 30s. If aoa's install path contains spaces, the probe is exposed through a symlink in a temp dir so the rule needs no quoting.
- Playwright MCP is pinned (`@playwright/mcp@0.0.86`) and runs headless and isolated, with `--allowed-origins` set to the deployed origins and `file://` blocked. Only a curated tool list is allowed. `browser_run_code_unsafe`, `browser_file_upload` and `browser_drop` are denied. Playwright documents `--allowed-origins` as not being a hard security boundary, so a page on an allowed origin could still redirect the browser elsewhere.

What this does not protect against: the verifier can still send arbitrary requests to your deployed services, so repro steps can create or change data there. A prompt-injected PR can also steer a verdict (for example, closing a real bug as not-reproduced) or the content of predicted issues. Run verify only against staging or local environments, and review predicted repro steps for untrusted PRs before verifying them.

## Development

```bash
pnpm test          # vitest (no network); AOA_REAL_EMBED=1 also runs the real-embedding smoke test
pnpm typecheck
pnpm dev -- predict owner/repo#1 --dry-run
```

Layout: `src/kb/` (mirror, chunk, embed, index, search), `src/github/` (`gh` wrappers, issue body format, PR summary), `src/llm/` (`claude -p` runner, env scrubbing, verify sandbox, prompts), `src/probe/` + `src/verify-http-probe-cli.ts` (the verifier's HTTP probe), `src/predict.ts`, `src/verify.ts` + `src/verify-issues-sequentially.ts` (verdict state machine), `src/types.ts` (shared zod schemas).
