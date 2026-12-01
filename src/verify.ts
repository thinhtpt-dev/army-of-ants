/**
 * `aoa verify`: after merge + deploy, re-run each predicted bug's repro steps
 * against the deployed services (curl + Playwright MCP via Claude), then label,
 * comment on and close/keep the issues and refresh the PR summary comment.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIssueWithComment, commentOnIssue, listBugIssuesForPr, type BugIssue } from "./github/bug-issues.js";
import { editIssueLabels, ensureLabels } from "./github/labels.js";
import { renderPrSummary, summaryEntriesFromIssues, upsertPrSummaryComment } from "./github/pr-summary-comment.js";
import { formatPrRef, parsePrRef, type PrRef } from "./github/pr-ref.js";
import { getPrMeta, isMerged } from "./github/pull-requests.js";
import { runClaude } from "./llm/claude-runner.js";
import { buildVerifyPrompt, playwrightMcpConfig } from "./llm/verify-prompt.js";
import { formatVerdictTable, renderVerificationComment, type VerdictRow } from "./report/console-and-comment-formatters.js";
import { LABELS, VerificationSchema, type PredictedBug, type ResolvedConfig, type Verification } from "./types.js";

const log = (m: string): void => void process.stderr.write(`${m}\n`);

/** Issues still awaiting a verdict: they carry `predicted` and a readable bug JSON block. */
export function selectIssuesToVerify(issues: BugIssue[]): Array<BugIssue & { bug: PredictedBug }> {
  return issues.filter((i): i is BugIssue & { bug: PredictedBug } => {
    if (!i.labels.includes(LABELS.predicted)) return false;
    if (!i.bug) log(`[aoa] skipping #${i.number}: bug JSON block missing or invalid`);
    return i.bug !== null;
  });
}

/** Label transition per verdict; `predicted` is always removed once a verdict exists. */
export const VERDICT_LABEL: Record<Verification["verdict"], string> = {
  reproduced: LABELS.confirmed,
  "not-reproduced": LABELS.notReproduced,
  inconclusive: LABELS.needsHuman,
};

export const artifactDirFor = (cfg: ResolvedConfig, ref: PrRef, issue: number): string =>
  join(cfg.home, "artifacts", `${ref.owner}-${ref.repo}-${ref.number}`, String(issue));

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

  if (!o.dryRun) await ensureLabels(ref); // labels may have been deleted since predict ran
  const mcpDir = mkdtempSync(join(tmpdir(), "aoa-mcp-"));
  const rows: VerdictRow[] = [];
  try {
    // Sequential on purpose: bugs may share state on the deployed env and browsers are heavy.
    for (const issue of todo) {
      const artifactDir = artifactDirFor(cfg, ref, issue.number);
      mkdirSync(artifactDir, { recursive: true });
      const mcpConfigPath = join(mcpDir, `playwright-${issue.number}.json`);
      writeFileSync(mcpConfigPath, playwrightMcpConfig(artifactDir));
      const verification = await verifyOne(cfg, slug, issue, artifactDir, mcpConfigPath);
      rows.push({ issue: issue.number, bug: issue.bug, verification });
      log(`[aoa] #${issue.number}: ${verification.verdict}`);
      if (!o.dryRun) await applyVerdict(ref, issue.number, verification, artifactDir);
    }
  } finally {
    rmSync(mcpDir, { recursive: true, force: true });
  }

  if (!o.dryRun) {
    // Built from the list we already hold plus this run's verdicts: no dependence on API read-after-write lag.
    const verdicts = new Map(rows.map((r) => [r.issue, r.verification.verdict]));
    const entries = summaryEntriesFromIssues(all).map((e) => ({ ...e, status: verdicts.get(e.issue) ?? e.status }));
    const summary = renderPrSummary(entries);
    await upsertPrSummaryComment(ref, summary);
  }
  process.stdout.write(formatVerdictTable(rows));
}

/** A failed run for one bug becomes "inconclusive" so the remaining bugs still get verified. */
async function verifyOne(cfg: ResolvedConfig, slug: string, issue: BugIssue & { bug: PredictedBug }, artifactDir: string, mcpConfigPath: string): Promise<Verification> {
  try {
    return await runClaude(cfg, {
      label: `verify ${slug} #${issue.number}`,
      prompt: buildVerifyPrompt({ issue: issue.number, bug: issue.bug, services: cfg.services, artifactDir }),
      schema: VerificationSchema,
      tools: "Bash,Read,Write",
      allowedTools: ["Bash", "Read", "Write", "mcp__playwright"],
      mcpConfigPath,
      addDirs: [artifactDir],
      cwd: artifactDir,
    });
  } catch (e) {
    const msg = (e as Error).message;
    log(`[aoa] #${issue.number}: verifier failed: ${msg}`);
    return { verdict: "inconclusive", observations: [`Verifier run failed: ${msg.slice(0, 500)}`], artifacts: [], summary: "Automated verification could not complete." };
  }
}

async function applyVerdict(ref: PrRef, issue: number, v: Verification, artifactDir: string): Promise<void> {
  await editIssueLabels(ref, issue, [VERDICT_LABEL[v.verdict]], [LABELS.predicted]);
  const comment = renderVerificationComment(v, artifactDir);
  if (v.verdict === "not-reproduced") await closeIssueWithComment(ref, issue, comment);
  else await commentOnIssue(ref, issue, comment);
}
