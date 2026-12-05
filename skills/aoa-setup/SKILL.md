---
name: aoa-setup
description: "Set up the aoa bug-first CLI for a repository: scan its services and docs into army-of-ants.yml, check every prerequisite in one batch, record how to run aoa and start the environment, then build the KB with aoa kb sync. Not for predicting or verifying bugs (aoa-predict, aoa-verify)."
when_to_use: "Invoke when a repo has no army-of-ants.yml yet, when aoa says its config is invalid, or when the user asks to onboard a repo to aoa."
argument-hint: "[repo path] [--staging <url,...>]"
metadata:
  version: "1.3.0"
---

# aoa-setup

Outcome: the target repo root holds a valid `army-of-ants.yml` and `.aoa/skill-env.yml`,
every prerequisite is confirmed, and `aoa kb sync` exits 0. The other aoa skills
(`aoa-predict`, `aoa-verify`, `aoa-atoz`) only read these files, so they never re-ask.

## Authority

- Writes only `army-of-ants.yml`, `.aoa/` in the target repo and the aoa home set in the
  config. Never commit, push or edit `.gitignore`; `.aoa/.gitignore` containing `*` keeps
  the folder out of git without touching the repo. The aoa skills leave only untracked
  files: these two, and the verify reports in `reportsDir`.
- Installing Playwright Chromium (~150 MB) or logging in to `gh`/`claude` is the user's
  call: list it as a gap with the exact command, do not run it unasked.
- Never write a token, password or URL with credentials into either file. aoa rejects
  `deployedUrl` and git source URLs with credentials at load.

## 1. Scan and draft `army-of-ants.yml`

Read the repo's README, workspace manifests and dev scripts before drafting. Schema and
semantics: `<army-of-ants>/README.md` section "Configure"; a working example:
`<army-of-ants>/examples/aoa-demo.army-of-ants.yml`.

- **home**: always set it explicitly to `~/.army-of-ants/<owner>-<repo>`. aoa's default
  is the shared `~/.army-of-ants`, and `kb sync` deletes every folder under `<home>/kb/`
  that is not a configured source, so two repos sharing a home wipe or mix each other's KB.
  Keep an existing config's `home` when re-running setup.
- **services**: one per deployable unit (workspace package, top-level app folder, or the
  whole repo). `repo` is the GitHub `owner/name` from `git remote get-url origin`; `path`
  is the sub-folder so changed files map to the service. `integratesWith` comes from real
  calls (fetch/axios base URLs, proxy config, env vars naming another service), not
  guesses. A `description` of one line helps predict.
- **deployedUrl**: the environment `aoa verify` will hit. With `--staging` use those URLs.
  Otherwise use local dev: take the port from the dev script, env defaults or the
  `listen(` call. Never point it at production; if the only known URL looks like
  production, ask.
- **kb.sources**: the docs folder(s) as `local` (absolute or config-relative path), named
  `docs`; the repo itself as `git` (its https URL, default branch), named after the repo,
  so predict can read code beyond the diff; other repos named in `integratesWith` that
  live elsewhere, as `git`; and an `issues` source named `past-bugs` with labels
  `[bug, bug-confirmed]` when `gh issue list --state closed --label bug --limit 1` finds any.
- **issues** (optional): ask whether predicted-bug issues should go to one central repo
  instead of each PR's own repo. If so, set `issues.repo: owner/name`, and the
  `past-bugs` source may point at that repo; otherwise leave the key out.
- Keep `predict` and `claude` defaults unless the user asked otherwise.

## 2. Record `.aoa/skill-env.yml`

Create `.aoa/.gitignore` containing `*` first, then:

```yaml
aoa: /abs/path/to/node /abs/path/to/army-of-ants/dist/cli.js   # or the absolute path of `aoa`
start: pnpm dev            # starts every service from the repo root; omit for staging
deployedSha: ./scripts/deployed-sha.sh   # optional: prints the commit staging runs
reportsDir: plans/reports  # optional, default plans/reports; a path under .aoa/ stays local
```

Resolve `aoa` to absolute paths (`command -v aoa`, or the node binary plus
`dist/cli.js`) so later runs do not depend on PATH or shell functions. Quote any path
that contains spaces inside the value, e.g. `aoa: "'/path with space/node' /abs/cli.js"`.
`start` is the one command a developer uses to bring the services up; take it from the
README or `package.json`/`Makefile`, never invent one. `deployedSha` is only for
environments you do not start (staging): without it, `aoa-verify` asks the user to confirm
the deploy includes the merge. Set it only when the user names such a command or endpoint.

## 3. Prerequisites, checked in one batch

Check all of these, then report every gap together with its fix command:

| Check | Ready when |
|---|---|
| `gh auth status` | the active account has `repo` scope and can write to the PR repo (and to `issues.repo` when set) |
| private `git` sources | `git ls-remote <url>` succeeds; fix with `gh auth setup-git` |
| `claude auth status` | `loggedIn: true` (Bedrock/Vertex are unsupported by aoa) |
| aoa built | `<army-of-ants>/dist/cli.js` and `dist/verify-http-probe-cli.js` exist (`pnpm build`) |
| Playwright Chromium | only if a service serves pages (returns `text/html`, or has `public/`/`index.html`): `npx -y @playwright/mcp@0.0.86 install-browser --dry-run chromium` prints an install location, and that path exists (the same check aoa's verify preflight runs); fix with `npx -y @playwright/mcp@0.0.86 install-browser chromium` |
| App-token login | when `gh api user` is refused, `AOA_GITHUB_LOGIN` is set to the bot's exact login |

## 4. Validate and sync

Run `<aoa> -c <repo>/army-of-ants.yml kb sync` from the repo root. The first run
downloads the embedding model and indexes the whole repo, which can outlast the shell
tool's default timeout: run it in the background and wait for it to exit. It loads and
validates the config, then mirrors and indexes every source; later runs re-index only
changed files. A config error names the bad field: fix the file and rerun. A failing
source does not stop the healthy ones but exits non-zero, so read the per-source lines
and fix or drop the failing source with the user.

## Done

Report: the services with their `deployedUrl`, the `home`, the KB sources with files
indexed, the `skill-env.yml` values, and any prerequisite still missing. Say that
`army-of-ants.yml` is untracked and holds no secrets, so the user can commit it to share
it with the team. Setup is done only when `kb sync` exited 0 and no prerequisite gap
remains; otherwise say which item blocks.
