/**
 * `aoa predict`: PR diff + KB -> Claude -> predicted bugs -> one GitHub issue
 * per bug plus a single summary comment on the PR. Re-runs are idempotent:
 * issues are matched by fingerprint and updated in place.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bugFingerprint, issueTitle, planIssueUpserts, renderBugIssueBody } from "./github/bug-issue-body.js";
import { createIssue, listBugIssuesForPr, updateIssue } from "./github/bug-issues.js";
import { ensureLabels } from "./github/labels.js";
import { currentCommentLogin } from "./github/own-marker-comment.js";
import { renderPrSummary, statusFromLabels, summaryEntriesFromIssues, upsertPrSummaryComment, type SummaryEntry } from "./github/pr-summary-comment.js";
import { crossRepoRef, formatPrRef, issuesRepoFor, parsePrRef, repoSlug } from "./github/pr-ref.js";
import { mapFilesToServices } from "./github/pr-service-mapping.js";
import { getPrDiff, getPrMeta, truncateDiff } from "./github/pull-requests.js";
import { searchKb } from "./kb/kb-search.js";
import { runClaude } from "./llm/claude-runner.js";
import { contractTermsFromDiff } from "./llm/predict-changed-contract-terms.js";
import { scanConsumers, type ConsumerSnippet } from "./llm/predict-consumer-scan.js";
import { buildKbQueries, extractChangedIdentifiers, gatherKbHits, gatherPastIncidents, issueSourceNames } from "./llm/predict-kb-context.js";
import { buildPredictPrompt } from "./llm/predict-prompt.js";
import { applyHiddennessPolicy } from "./predict-hiddenness-policy.js";
import { registerCleanup } from "./process-cleanup-registry.js";
import { formatBugsText } from "./report/console-and-comment-formatters.js";
import { BUG_TYPES, LABELS, ModelPredictionSchema, type PredictedBug, type ResolvedConfig, type Service } from "./types.js";

const log = (m: string): void => void process.stderr.write(`${m}\n`);

/**
 * Canonicalises service names (case-insensitive match to config) and drops bugs
 * naming an unknown service: verify could not resolve a deployedUrl for them.
 */
export function sanitizeBugs(bugs: PredictedBug[], services: Service[], maxBugs: number, warn = log): PredictedBug[] {
  const byLower = new Map(services.map((s) => [s.name.toLowerCase(), s.name]));
  const out: PredictedBug[] = [];
  for (const b of bugs) {
    const service = byLower.get(b.service.toLowerCase());
    if (!service) {
      warn(`[aoa] dropping bug "${b.title}": unknown service "${b.service}"`);
      continue;
    }
    const repro = b.repro.map((s) => ({ ...s, service: byLower.get(s.service.toLowerCase()) ?? s.service }));
    out.push({ ...b, service, repro });
  }
  return out.slice(0, maxBugs);
}

/**
 * aoa's own `type:*` labels other than the bug's current type (left behind when a re-predict
 * changes the type). `type:*` labels outside BUG_TYPES belong to someone else and are kept.
 */
export function staleTypeLabels(labels: string[], type: PredictedBug["type"]): string[] {
  // GitHub label names are case-insensitive, so `Type:Gap` is aoa's `type:gap`.
  const current = LABELS.type(type);
  const ours = new Set(BUG_TYPES.map((t) => LABELS.type(t)));
  return labels.filter((l) => ours.has(l.toLowerCase()) && l.toLowerCase() !== current);
}

/** Consumer scan of the KB mirror; a failure only costs this prompt section. */
function findConsumers(cfg: ResolvedConfig, prRepo: string, files: string[], diff: string): ConsumerSnippet[] {
  try {
    return scanConsumers({ kbDir: cfg.kbDir, sources: cfg.kb.sources, prRepo, changedFiles: files, terms: contractTermsFromDiff(diff) });
  } catch (e) {
    log(`[aoa] consumer scan failed, continuing without it: ${(e as Error).message}`);
    return [];
  }
}

export async function predictForPr(cfg: ResolvedConfig, pr: string, o: { dryRun: boolean }): Promise<void> {
  const ref = parsePrRef(pr);
  const slug = formatPrRef(ref);
  const issuesRepo = issuesRepoFor(cfg, ref);
  // Fail before the model run (and any write) if aoa cannot tell which comments are its own.
  if (!o.dryRun) await currentCommentLogin();
  log(`[aoa] predict ${slug}: loading PR`);
  const [meta, rawDiff] = await Promise.all([getPrMeta(ref), getPrDiff(ref)]);
  const { diff, truncated } = truncateDiff(rawDiff);
  if (truncated) log(`[aoa] diff is ${rawDiff.length} chars; truncated for the prompt`);

  const files = meta.files.map((f) => f.path);
  const mapping = mapFilesToServices(cfg.services, repoSlug(ref), files);
  log(`[aoa] services touched: ${mapping.touched.map((s) => s.name).join(", ")}; integration: ${mapping.integration.map((s) => s.name).join(", ") || "none"}`);

  const queries = buildKbQueries({ title: meta.title, body: meta.body, files, identifiers: extractChangedIdentifiers(rawDiff) });
  const search = (q: string, k: number) => searchKb(cfg, q, k);
  const allHits = await gatherKbHits(queries, cfg.predict.topK, search, log);
  // Issue-source hits are shown as past incidents, not repeated among the general hits.
  const issueSources = issueSourceNames(cfg.kb.sources);
  const hits = allHits.filter((h) => !issueSources.has(h.source));
  const incidents = await gatherPastIncidents(queries, allHits, issueSources, cfg.predict.topK, search, log);
  const consumers = findConsumers(cfg, repoSlug(ref), files, rawDiff);
  log(`[aoa] KB: ${queries.length} queries -> ${hits.length} hits, ${incidents.length} past incidents, ${consumers.length} consumer snippets`);

  // Already-filed issues go into the prompt so the model links repeats instead of re-wording them.
  const existing = await listBugIssuesForPr(issuesRepo, ref);
  const hasKb = existsSync(cfg.kbDir);
  const prompt = buildPredictPrompt({
    prSlug: slug, title: meta.title, body: meta.body, baseRef: meta.baseRefName, headRef: meta.headRefName,
    files, diff, mapping, hits, consumers, incidents, existing: existing.map((i) => ({ number: i.number, title: i.title, state: i.state })), maxBugs: cfg.predict.maxBugs, kbDir: hasKb ? cfg.kbDir : "(no KB mirror on this machine)",
  });
  // dontAsk confines Read/Grep/Glob to cwd: the KB mirror, or an empty temp dir when there is none.
  const emptyDir = hasKb ? undefined : mkdtempSync(join(tmpdir(), "aoa-nokb-"));
  const unregister = emptyDir ? registerCleanup(() => rmSync(emptyDir, { recursive: true, force: true })) : () => undefined;
  let prediction;
  try {
    prediction = await runClaude(cfg, {
      label: `predict ${slug}`, prompt, schema: ModelPredictionSchema, tools: "Read,Grep,Glob", cwd: emptyDir ?? cfg.kbDir,
    });
  } finally {
    if (emptyDir) rmSync(emptyDir, { recursive: true, force: true });
    unregister();
  }
  // Hiddenness first: it orders needs-context bugs ahead, so the maxBugs cap keeps them.
  const bugs = sanitizeBugs(applyHiddennessPolicy(
    prediction.bugs,
    { changedFiles: files, prRepo: repoSlug(ref), sources: cfg.kb.sources, kbDir: hasKb ? cfg.kbDir : undefined },
    cfg.predict.maxObvious,
    log,
  ), cfg.services, cfg.predict.maxBugs);

  if (o.dryRun) {
    process.stdout.write(formatBugsText(bugs));
    process.stdout.write(`\n${JSON.stringify({ pr: slug, bugs: bugs.map((b) => ({ fp: bugFingerprint(ref.number, b), ...b })) }, null, 2)}\n`);
    return;
  }

  await ensureLabels(issuesRepo);
  const existingByNumber = new Map(existing.map((i) => [i.number, i]));
  const plans = planIssueUpserts(ref.number, bugs, existing.map((i) => ({ number: i.number, fp: i.fp })));
  const touchedEntries = new Map<number, SummaryEntry>();

  for (const p of plans) {
    const title = issueTitle(p.bug);
    const body = renderBugIssueBody(ref, p.bug, issuesRepo);
    const baseLabels = [LABELS.root, LABELS.type(p.bug.type)];
    if (p.existing === undefined) {
      const n = await createIssue(issuesRepo, title, body, [...baseLabels, LABELS.predicted]);
      log(`[aoa] created issue ${crossRepoRef(repoSlug(ref), issuesRepo, n)}: ${p.bug.title}`);
      touchedEntries.set(n, { issue: n, bug: p.bug, status: "predicted" });
    } else {
      // Keep an existing verdict: re-predicting must not reset a verified issue to "predicted".
      const labels = existingByNumber.get(p.existing)?.labels ?? [];
      const status = statusFromLabels(labels);
      const add = status === "predicted" ? [...baseLabels, LABELS.predicted] : baseLabels;
      await updateIssue(issuesRepo, p.existing, title, body, add, staleTypeLabels(labels, p.bug.type));
      log(`[aoa] updated issue ${crossRepoRef(repoSlug(ref), issuesRepo, p.existing)}: ${p.bug.title}`);
      touchedEntries.set(p.existing, { issue: p.existing, bug: p.bug, status });
    }
  }

  // Summary = earlier aoa issues for this PR (kept as-is) + this run's issues, built locally to avoid list lag.
  const entries = [
    ...summaryEntriesFromIssues(existing).filter((e) => !touchedEntries.has(e.issue)),
    ...touchedEntries.values(),
  ].sort((a, b) => a.issue - b.issue);
  const summary = renderPrSummary(entries, { pr: repoSlug(ref), issues: issuesRepo });
  await upsertPrSummaryComment(ref, summary);
  process.stdout.write(`${summary}\n`);
}
