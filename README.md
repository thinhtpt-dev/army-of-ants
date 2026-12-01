# army-of-ants (`aoa`)

A bug-first CLI. When a PR is opened, `aoa predict` reads the diff plus a knowledge base (KB) about your services and files the bugs the change is likely to introduce: UI/UX, performance, gaps and edge cases, with extra weight on contracts between services. After the PR is merged and deployed, `aoa verify` has an agent run each bug's repro steps against the deployed services and records the verdict on the issue.

```
aoa kb sync                 mirror + index KB sources (local folders, git repos, closed bug issues)
aoa predict <PR>            PR diff + KB  -> claude -p -> 1 issue per bug + 1 summary comment on the PR
aoa verify  <PR>            merged PR     -> claude -p + curl/Playwright on deployedUrl -> verdict per issue
```

## Requirements

- Node 20+ and pnpm
- [`gh`](https://cli.github.com) logged in with `repo` scope
- [Claude Code](https://docs.claude.com/claude-code) (`claude`) logged in; all LLM calls go through `claude -p` headless, so no Anthropic API key is needed
- For browser repro steps: Playwright browsers (`npx playwright install chromium`); `@playwright/mcp` is fetched with `npx` on first use

## Install

```bash
pnpm install
pnpm build
pnpm link --global   # exposes `aoa`; or run `node dist/cli.js`
```

## Configure: `army-of-ants.yml`

`aoa` reads `./army-of-ants.yml` (override with `-c <file>`). Relative paths resolve from the config file's folder. See [`examples/aoa-demo.army-of-ants.yml`](examples/aoa-demo.army-of-ants.yml).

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

Mirrors each source into `<home>/kb/<source>/`: local folders are copied, git repos are shallow-cloned and then fetched, and closed issues with the given labels are written as one markdown file each. Text files are split into ~60-line chunks, embedded locally with `Xenova/bge-small-en-v1.5` (transformers.js, downloads once) and stored in SQLite with `sqlite-vec` and FTS5. Only changed files are re-embedded, so a second run with no changes reports `indexed: 0`. If any source fails, the healthy ones are still indexed and the command exits non-zero, listing the failures.

`aoa kb search "<query>" -k 8` runs the same hybrid search (vector and keyword, merged by reciprocal rank fusion) that predict uses.

### `aoa predict <PR>`

`<PR>` is a URL or `owner/repo#123`. It maps changed files to services, pulls KB hits for the PR title, files and changed identifiers, and asks Claude (read-only access to the KB mirror) for at most `maxBugs` bugs. Each bug must cite a diff line or KB file and carry executable repro steps. It then:

- creates one issue per bug in the PR's repo, labelled `bug-first`, `predicted` and `type:<ui-ux|performance|gap|edge-case>`. The issue body holds the full bug as JSON for `verify`;
- posts or updates one summary comment on the PR.

Re-running is safe: issues already filed for the PR are passed to the model, which links repeats to them, so they are updated rather than duplicated. A verdict already recorded is kept. `--dry-run` prints the bugs without writing to GitHub.

### `aoa verify <PR>`

Requires the PR to be merged (`--allow-unmerged` overrides this). For each issue still labelled `predicted`, Claude runs the repro steps against the services' `deployedUrl`, using curl for HTTP steps and Playwright MCP for browser steps. It saves evidence under `<home>/artifacts/<owner>-<repo>-<pr>/<issue>/` and returns a verdict:

| Verdict | Issue |
|---|---|
| reproduced | `bug-confirmed`, stays open, comment with observations and artifact paths |
| not-reproduced | `bug-not-reproduced`, closed with a comment |
| inconclusive (or the verifier failed) | `needs-human`, stays open |

The PR summary comment is updated with the verdicts. Repro steps run against the real environment and may create data there, so point `deployedUrl` at staging or local, never at production.

## Development

```bash
pnpm test          # vitest (no network); AOA_REAL_EMBED=1 also runs the real-embedding smoke test
pnpm typecheck
pnpm dev -- predict owner/repo#1 --dry-run
```

Layout: `src/kb/` (mirror, chunk, embed, index, search), `src/github/` (`gh` wrappers, issue body format, PR summary), `src/llm/` (`claude -p` runner and prompts), `src/predict.ts`, `src/verify.ts`, `src/types.ts` (shared zod schemas).
