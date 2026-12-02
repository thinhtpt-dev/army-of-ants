/**
 * Pure rendering/parsing of predicted-bug issue bodies. The body is both a
 * human report and machine state: a hidden marker identifies the PR and bug
 * fingerprint, and a ```json block carries the full PredictedBug so verify can
 * read the repro steps back without any local database.
 */
import { createHash } from "node:crypto";
import { PredictedBugSchema, type PredictedBug } from "../types.js";
import { crossRepoRef, repoSlug, sameRepo, type PrRef } from "./pr-ref.js";

/** Lowercase, punctuation-free, single-spaced — so cosmetic title edits by the LLM keep the same fingerprint. */
export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/**
 * Stable identity of a bug within a PR: sha1(pr|service|type|normalized title)[0..12].
 * The PR's repo is not part of it, so issues filed before the marker named the repo keep their fingerprint.
 */
export function bugFingerprint(pr: number, bug: Pick<PredictedBug, "service" | "type" | "title">): string {
  const key = `${pr}|${bug.service.toLowerCase()}|${bug.type}|${normalizeTitle(bug.title)}`;
  return createHash("sha1").update(key).digest("hex").slice(0, 12);
}

/**
 * Hidden marker naming the PR and fingerprint. `prRepo` is written only for a central issues repo,
 * where it tells PRs of different repos apart; an issue in the PR's own repo omits it, so it keeps
 * matching after that repo is renamed or transferred.
 */
export const bugMarker = (prRepo: string | undefined, pr: number, fp: string): string =>
  `<!-- aoa:bug ${prRepo ? `repo=${prRepo} ` : ""}pr=${pr} fp=${fp} -->`;

/** Accepts markers with and without `repo=`. */
const MARKER_RE = /<!-- aoa:bug (?:repo=([\w.-]+\/[\w.-]+) )?pr=(\d+) fp=([0-9a-f]{12}) -->/;
const JSON_BLOCK_RE = /```json\n([\s\S]*?)\n```/g;

export interface ParsedBugIssue {
  /** The PR's `owner/name`; set only on issues filed in a central issues repo. */
  repo?: string;
  pr: number;
  fp: string;
  /** null when the marker is present but the json block is missing or invalid (e.g. hand-edited). */
  bug: PredictedBug | null;
}

export function issueTitle(bug: PredictedBug): string {
  return `[${bug.type}] ${bug.title}`;
}

/** Body of the issue filed in `issuesRepo` for a bug predicted on PR `ref`. */
export function renderBugIssueBody(ref: PrRef, bug: PredictedBug, issuesRepo: string = repoSlug(ref)): string {
  const prRepo = repoSlug(ref);
  const fp = bugFingerprint(ref.number, bug);
  const steps = bug.repro
    .map((s, i) => `${i + 1}. **${s.kind}** \`${s.service}\` \`${s.target}\` — ${s.action}\n   - Bug looks like: ${s.expectBug}`)
    .join("\n");
  // Backticks are escaped inside the JSON so LLM text containing ``` can never close the fence early.
  const json = JSON.stringify(bug, null, 2).replace(/`/g, "\\u0060");
  return [
    bugMarker(sameRepo(issuesRepo, prRepo) ? undefined : prRepo, ref.number, fp),
    `> 🐜 Predicted by **army-of-ants** for PR ${crossRepoRef(issuesRepo, prRepo, ref.number)}. Verification runs after the PR is merged and deployed.`,
    "",
    `**Service:** \`${bug.service}\` · **Type:** ${bug.type} · **Severity:** ${bug.severity}${bug.hiddenness ? ` · **Hiddenness:** ${bug.hiddenness}` : ""}`,
    "",
    "### Why this is likely a bug",
    bug.rationale,
    "",
    ...(bug.whyHidden ? ["### Why a diff-only review misses this", bug.whyHidden, ""] : []),
    "### Evidence",
    ...bug.evidence.map((e) => `- \`${e}\``),
    "",
    "### Repro steps",
    steps,
    "",
    "### Expected behaviour",
    bug.expected,
    "",
    "<details><summary>Machine-readable bug (used by <code>aoa verify</code>)</summary>",
    "",
    "```json",
    json,
    "```",
    "",
    "</details>",
  ].join("\n");
}

/** Returns null when the body carries no aoa marker (not ours). */
export function parseBugIssueBody(body: string): ParsedBugIssue | null {
  const m = MARKER_RE.exec(body);
  if (!m) return null;
  const blocks = [...body.matchAll(JSON_BLOCK_RE)];
  const last = blocks.at(-1)?.[1];
  let bug: PredictedBug | null = null;
  if (last !== undefined) {
    try {
      const r = PredictedBugSchema.safeParse(JSON.parse(last));
      bug = r.success ? r.data : null;
    } catch {
      bug = null;
    }
  }
  return { ...(m[1] ? { repo: m[1] } : {}), pr: Number(m[2]), fp: m[3]!, bug };
}

/**
 * Whether a parsed marker belongs to PR `ref` when listed from `issuesRepo`: same PR number and
 * either the marker's repo is the PR's repo, or the marker has no repo and the issues live in
 * the PR's own repo.
 */
export function issueBelongsToPr(meta: Pick<ParsedBugIssue, "repo" | "pr">, ref: PrRef, issuesRepo: string): boolean {
  if (meta.pr !== ref.number) return false;
  const prRepo = repoSlug(ref);
  return meta.repo !== undefined ? sameRepo(meta.repo, prRepo) : sameRepo(issuesRepo, prRepo);
}

export interface ExistingBugIssue {
  number: number;
  fp: string;
}

export interface IssueUpsertPlan {
  bug: PredictedBug;
  fp: string;
  /** Issue to update in place; undefined means create a new one. */
  existing?: number;
}

/**
 * Decides create-vs-update per predicted bug. Bugs whose fingerprint repeats
 * within the same prediction are dropped so one run never files duplicates; a
 * second bug mapped to an already-used issue is dropped with a warning.
 */
export function planIssueUpserts(
  pr: number,
  bugs: PredictedBug[],
  existing: ExistingBugIssue[],
  warn: (line: string) => void = (l) => void process.stderr.write(`${l}\n`),
): IssueUpsertPlan[] {
  const byFp = new Map(existing.map((e) => [e.fp, e.number]));
  const known = new Set(existing.map((e) => e.number));
  const seen = new Set<string>();
  const usedIssues = new Set<number>();
  const plans: IssueUpsertPlan[] = [];
  for (const { existingIssue, ...bug } of bugs) {
    const fp = bugFingerprint(pr, bug);
    if (seen.has(fp)) continue;
    seen.add(fp);
    // The model's explicit link wins (titles drift between runs); the fingerprint is the fallback.
    const linked = existingIssue !== undefined && known.has(existingIssue) ? existingIssue : byFp.get(fp);
    if (linked !== undefined && usedIssues.has(linked)) {
      // Two bugs mapped to one issue: keep the first, say so instead of dropping silently.
      warn(`[aoa] dropping bug "${bug.title}": issue #${linked} is already used by another bug in this prediction`);
      continue;
    }
    if (linked !== undefined) usedIssues.add(linked);
    plans.push({ bug, fp, existing: linked });
  }
  return plans;
}
