/**
 * `aoa verify`: after merge + deploy, re-run each predicted bug's repro steps
 * against the deployed services (HTTP probe + Playwright MCP via a sandboxed
 * Claude), then comment on, label and close/keep the issues and refresh the PR
 * summary comment. Exits non-zero if any issue could not be verified or recorded.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { closeIssue, commentOnIssue, listBugIssuesForPr, type BugIssue } from "./github/bug-issues.js";
import { editIssueLabels, ensureLabels } from "./github/labels.js";
import { renderPrSummary, summaryEntriesFromIssues, upsertPrSummaryComment } from "./github/pr-summary-comment.js";
import { formatPrRef, parsePrRef, type PrRef } from "./github/pr-ref.js";
import { getPrMeta, isMerged } from "./github/pull-requests.js";
import { runClaude } from "./llm/claude-runner.js";
import { buildVerifyPrompt } from "./llm/verify-prompt.js";
import {
  deployedOrigins, listArtifactFiles, playwrightMcpConfig, prepareProbeCommand, probeEnv, verifyAllowedTools, verifyDisallowedTools,
} from "./llm/verify-sandbox.js";
import { formatVerdictTable, renderVerificationComment } from "./report/console-and-comment-formatters.js";
import { LABELS, VerifierOutputSchema, type PredictedBug, type ResolvedConfig, type Verification } from "./types.js";
import { verifyIssuesSequentially, type VerifyActions, type VerifyTarget } from "./verify-issues-sequentially.js";

export { VERDICT_LABEL } from "./verify-issues-sequentially.js";

const log = (m: string): void => void process.stderr.write(`${m}\n`);

/** Issues still awaiting a verdict: they carry `predicted` and a readable bug JSON block. */
export function selectIssuesToVerify(issues: BugIssue[]): Array<BugIssue & { bug: PredictedBug }> {
  return issues.filter((i): i is BugIssue & { bug: PredictedBug } => {
    if (!i.labels.includes(LABELS.predicted)) return false;
    if (!i.bug) log(`[aoa] skipping #${i.number}: bug JSON block missing or invalid`);
    return i.bug !== null;
  });
}

export const artifactDirFor = (cfg: ResolvedConfig, ref: PrRef, issue: number): string =>
  join(cfg.home, "artifacts", `${ref.owner}-${ref.repo}-${ref.number}`, String(issue));

/** Keeps the operator's home path out of public comments. */
const displayPath = (p: string): string => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

export async function verifyForPr(cfg: ResolvedConfig, pr: string, o: { dryRun: boolean; allowUnmerged: boolean }): Promise<void> {
  const ref = parsePrRef(pr);
  const slug = formatPrRef(ref);
  const meta = await getPrMeta(ref);
  if (!isMerged(meta) && !o.allowUnmerged) {
    throw new Error(`${slug} is not merged (state ${meta.state}); verify runs after merge + deploy. Use --allow-unmerged to override.`);
  }

  const all = await listBugIssuesForPr(ref);
  const todo = selectIssuesToVerify(all);
  if (!todo.length) {
    log(`[aoa] verify ${slug}: no issues awaiting verification`);
    return;
  }
  log(`[aoa] verify ${slug}: ${todo.length} bug(s) to verify`);

  // Setup failures abort before any issue is touched.
  const probe = prepareProbeCommand();
  try {
    if (!o.dryRun) await ensureLabels(ref); // labels may have been deleted since predict ran
  } catch (e) {
    probe.cleanup();
    throw e;
  }
  const mcpDir = mkdtempSync(join(tmpdir(), "aoa-mcp-"));
  let outcome;
  try {
    const actions = realVerifyActions(cfg, ref, slug, probe.path, mcpDir);
    outcome = await verifyIssuesSequentially(todo, actions, { dryRun: o.dryRun });
  } finally {
    rmSync(mcpDir, { recursive: true, force: true });
    probe.cleanup();
  }

  if (!o.dryRun) {
    // Built from the list we already hold plus this run's recorded verdicts: no dependence on API read-after-write lag.
    const verdicts = new Map(outcome.verified.filter((r) => r.applied).map((r) => [r.issue, r.verification.verdict]));
    const entries = summaryEntriesFromIssues(all).map((e) => ({ ...e, status: verdicts.get(e.issue) ?? e.status }));
    try {
      await upsertPrSummaryComment(ref, renderPrSummary(entries));
    } catch (e) {
      outcome.failures.push(`PR summary comment: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  process.stdout.write(formatVerdictTable(outcome.verified));
  if (outcome.failures.length) {
    throw new Error(`verify ${slug}: ${outcome.failures.length} problem(s); unverified issues keep "${LABELS.predicted}" and can be re-run:\n${outcome.failures.join("\n")}`);
  }
}

function realVerifyActions(cfg: ResolvedConfig, ref: PrRef, slug: string, probePath: string, mcpDir: string): VerifyActions {
  const origins = deployedOrigins(cfg.services);
  return {
    log,
    verify: async (issue: VerifyTarget): Promise<Verification> => {
      const artifactDir = artifactDirFor(cfg, ref, issue.number);
      // Fresh dir per run: the artifact list is "files present after this run", so stale files must not leak in.
      rmSync(artifactDir, { recursive: true, force: true });
      mkdirSync(artifactDir, { recursive: true });
      const mcpConfigPath = join(mcpDir, `playwright-${issue.number}.json`);
      writeFileSync(mcpConfigPath, playwrightMcpConfig(artifactDir, origins));
      const out = await runClaude(cfg, {
        label: `verify ${slug} #${issue.number}`,
        prompt: buildVerifyPrompt({ issue: issue.number, bug: issue.bug, services: cfg.services, probePath }),
        schema: VerifierOutputSchema,
        tools: "Bash",
        allowedTools: verifyAllowedTools(probePath),
        disallowedTools: verifyDisallowedTools(),
        mcpConfigPath,
        cwd: artifactDir,
        extraEnv: probeEnv(cfg.services, artifactDir),
      });
      return { ...out, artifacts: listArtifactFiles(artifactDir) };
    },
    renderComment: (issue, v) => renderVerificationComment(v, displayPath(artifactDirFor(cfg, ref, issue.number))),
    comment: (issue, body) => commentOnIssue(ref, issue, body),
    editLabels: (issue, add, remove) => editIssueLabels(ref, issue, add, remove),
    close: (issue) => closeIssue(ref, issue),
  };
}
