/**
 * `aoa verify`: after merge + deploy, re-run each predicted bug's repro steps
 * against the deployed services (HTTP probe + Playwright MCP via a sandboxed
 * Claude), then comment on, label and close/keep the issues and refresh the PR
 * summary comment. A preflight proves the tooling works before any GitHub write.
 * Exits non-zero if any issue could not be verified or recorded.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeIssue, verdictSinceLastReopen, listIssueEvents, listBugIssuesForPr, type BugIssue } from "./github/bug-issues.js";
import { ensureLabels } from "./github/labels.js";
import { currentCommentLogin } from "./github/own-marker-comment.js";
import { renderPrSummary, summaryEntriesFromIssues, upsertPrSummaryComment } from "./github/pr-summary-comment.js";
import { crossRepoRef, formatPrRef, issuesRepoFor, parsePrRef, repoSlug, sameRepo, type PrRef } from "./github/pr-ref.js";
import { getPrMeta, isMerged } from "./github/pull-requests.js";
import { prepareProbeCommand } from "./llm/verify-sandbox.js";
import { registerCleanup } from "./process-cleanup-registry.js";
import { formatVerdictTable } from "./report/console-and-comment-formatters.js";
import { LABELS, type PredictedBug, type ResolvedConfig } from "./types.js";
import { sameRepoIssueRef, verifyIssuesSequentially, type VerifyOutcome } from "./verify-issues-sequentially.js";
import { runVerifyPreflight } from "./verify-preflight.js";
import { realVerifyActions } from "./verify-real-actions.js";

export { VERDICT_LABEL } from "./verify-issues-sequentially.js";
export { artifactDirFor } from "./verify-real-actions.js";

const log = (m: string): void => void process.stderr.write(`${m}\n`);

/** Issues still awaiting a verdict: they carry `predicted` and a readable bug JSON block. */
export function selectIssuesToVerify(issues: BugIssue[], issueRef = sameRepoIssueRef): Array<BugIssue & { bug: PredictedBug }> {
  return issues.filter((i): i is BugIssue & { bug: PredictedBug } => {
    if (!i.labels.includes(LABELS.predicted)) return false;
    if (!i.bug) log(`[aoa] skipping ${issueRef(i.number)}: bug JSON block missing or invalid`);
    return i.bug !== null;
  });
}

/**
 * Recorded `not-reproduced` verdicts whose close failed in an earlier run: still open, no `predicted`,
 * and no other verdict label (a confirmed or needs-human result is never auto-closed).
 */
export function selectIssuesToClose(issues: BugIssue[]): BugIssue[] {
  const blockers = [LABELS.predicted, LABELS.confirmed, LABELS.needsHuman];
  return issues.filter((i) => i.state === "OPEN" && i.labels.includes(LABELS.notReproduced) && !blockers.some((l) => i.labels.includes(l)));
}

/**
 * Drops leftovers a human reopened after aoa's verdict: that is their call. A reopened issue
 * that got a fresh verdict after the reopen (re-verify whose close failed) is still closed.
 * Only reopened issues cost an events lookup; a failed lookup leaves that issue open and is
 * reported as a failure without blocking the other issues.
 */
export async function withoutHumanReopens(
  issuesRepo: string,
  issues: BugIssue[],
  failures: string[],
  events: (n: number) => ReturnType<typeof listIssueEvents> = (n) => listIssueEvents(issuesRepo, n),
  issueRef = sameRepoIssueRef,
): Promise<BugIssue[]> {
  const kept: BugIssue[] = [];
  for (const i of issues) {
    if (i.stateReason !== "reopened") {
      kept.push(i);
      continue;
    }
    try {
      if (verdictSinceLastReopen(await events(i.number), LABELS.notReproduced, LABELS.predicted)) kept.push(i);
      else log(`[aoa] ${issueRef(i.number)}: not reproduced, but reopened by someone since; leaving it open`);
    } catch (e) {
      failures.push(`${issueRef(i.number)}: reading its events to check a reopen failed, left open: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return kept;
}

export async function verifyForPr(cfg: ResolvedConfig, pr: string, o: { dryRun: boolean; allowUnmerged: boolean }): Promise<void> {
  const ref = parsePrRef(pr);
  const slug = formatPrRef(ref);
  const meta = await getPrMeta(ref);
  if (!isMerged(meta) && !o.allowUnmerged) {
    throw new Error(`${slug} is not merged (state ${meta.state}); verify runs after merge + deploy. Use --allow-unmerged to override.`);
  }

  const issuesRepo = issuesRepoFor(cfg, ref);
  const issueRef = (n: number): string => crossRepoRef(repoSlug(ref), issuesRepo, n);
  const all = await listBugIssuesForPr(issuesRepo, ref);
  if (!all.length && !sameRepo(issuesRepo, repoSlug(ref))) {
    log(`[aoa] warning: no aoa issues for ${slug} in ${issuesRepo}; if it was predicted before issues.repo was set, its issues are still in ${repoSlug(ref)} (see README "Switching to a central repo")`);
  }
  const todo = selectIssuesToVerify(all, issueRef);
  const outcome: VerifyOutcome = { verified: [], failures: [] };
  const toClose = await withoutHumanReopens(issuesRepo, selectIssuesToClose(all), outcome.failures, undefined, issueRef);
  if (!todo.length && !toClose.length && !outcome.failures.length) {
    log(`[aoa] verify ${slug}: no issues awaiting verification`);
    return;
  }
  log(`[aoa] verify ${slug}: ${todo.length} bug(s) to verify, ${toClose.length} not-reproduced issue(s) to close`);

  // Setup failures abort before any issue is touched.
  const probe = todo.length ? prepareProbeCommand() : undefined;
  const unregisterProbe = probe ? registerCleanup(probe.cleanup) : () => undefined;
  try {
    if (probe) {
      const problems = await runVerifyPreflight({ services: cfg.services, probePath: probe.path, bugs: todo.map((i) => i.bug) });
      if (problems.length) {
        throw new Error(`verify ${slug}: preflight failed, no issue was touched; fix the setup and re-run:\n${problems.map((p) => `- ${p}`).join("\n")}`);
      }
      if (!o.dryRun) {
        await currentCommentLogin(); // fail before any write if aoa cannot tell which comments are its own
        await ensureLabels(issuesRepo); // labels may have been deleted since predict ran
      }
    } else if (!o.dryRun) {
      await currentCommentLogin();
    }
    await closeLeftovers(issuesRepo, toClose, o.dryRun, outcome, issueRef);
    if (probe) {
      const result = await verifyWithTempMcpDir(cfg, ref, issuesRepo, slug, probe.path, todo, o.dryRun, issueRef);
      outcome.verified.push(...result.verified);
      outcome.failures.push(...result.failures);
    }
  } finally {
    probe?.cleanup();
    unregisterProbe();
  }

  if (!o.dryRun) {
    // Built from the list we already hold plus this run's recorded verdicts: no dependence on API read-after-write lag.
    const verdicts = new Map(outcome.verified.filter((r) => r.applied).map((r) => [r.issue, r.verification.verdict]));
    const entries = summaryEntriesFromIssues(all).map((e) => ({ ...e, status: verdicts.get(e.issue) ?? e.status }));
    try {
      await upsertPrSummaryComment(ref, renderPrSummary(entries, { pr: repoSlug(ref), issues: issuesRepo }));
    } catch (e) {
      outcome.failures.push(`PR summary comment: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  process.stdout.write(formatVerdictTable(outcome.verified));
  if (outcome.failures.length) {
    throw new Error(`verify ${slug}: ${outcome.failures.length} problem(s); unverified issues keep "${LABELS.predicted}" and can be re-run:\n${outcome.failures.join("\n")}`);
  }
}

/** Closes not-reproduced issues left open by a failed close; no model run is needed. */
async function closeLeftovers(
  issuesRepo: string, issues: BugIssue[], dryRun: boolean, outcome: VerifyOutcome, issueRef: (n: number) => string,
): Promise<void> {
  for (const i of issues) {
    if (dryRun) {
      log(`[aoa] ${issueRef(i.number)}: not reproduced but still open; would close it`);
      continue;
    }
    try {
      await closeIssue(issuesRepo, i.number);
      log(`[aoa] ${issueRef(i.number)}: closed (not reproduced in an earlier run)`);
    } catch (e) {
      outcome.failures.push(`${issueRef(i.number)}: closing the not-reproduced issue failed: ${(e as Error).message.split("\n")[0]}`);
    }
  }
}

async function verifyWithTempMcpDir(
  cfg: ResolvedConfig, ref: PrRef, issuesRepo: string, slug: string, probePath: string, todo: Array<BugIssue & { bug: PredictedBug }>, dryRun: boolean,
  issueRef: (n: number) => string,
): Promise<VerifyOutcome> {
  const mcpDir = mkdtempSync(join(tmpdir(), "aoa-mcp-"));
  const removeMcpDir = (): void => rmSync(mcpDir, { recursive: true, force: true });
  const unregister = registerCleanup(removeMcpDir);
  try {
    return await verifyIssuesSequentially(todo, realVerifyActions(cfg, ref, issuesRepo, slug, probePath, mcpDir, log), { dryRun, issueRef });
  } finally {
    removeMcpDir();
    unregister();
  }
}
