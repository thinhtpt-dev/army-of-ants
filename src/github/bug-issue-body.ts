/**
 * Pure rendering/parsing of predicted-bug issue bodies. The body is both a
 * human report and machine state: a hidden marker identifies the PR and bug
 * fingerprint, and a ```json block carries the full PredictedBug so verify can
 * read the repro steps back without any local database.
 */
import { createHash } from "node:crypto";
import { PredictedBugSchema, type PredictedBug } from "../types.js";

/** Lowercase, punctuation-free, single-spaced — so cosmetic title edits by the LLM keep the same fingerprint. */
export function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/** Stable identity of a bug within a PR: sha1(pr|service|type|normalized title)[0..12]. */
export function bugFingerprint(pr: number, bug: Pick<PredictedBug, "service" | "type" | "title">): string {
  const key = `${pr}|${bug.service.toLowerCase()}|${bug.type}|${normalizeTitle(bug.title)}`;
  return createHash("sha1").update(key).digest("hex").slice(0, 12);
}

export const bugMarker = (pr: number, fp: string): string => `<!-- aoa:bug pr=${pr} fp=${fp} -->`;

const MARKER_RE = /<!-- aoa:bug pr=(\d+) fp=([0-9a-f]{12}) -->/;
const JSON_BLOCK_RE = /```json\n([\s\S]*?)\n```/g;

export interface ParsedBugIssue {
  pr: number;
  fp: string;
  /** null when the marker is present but the json block is missing or invalid (e.g. hand-edited). */
  bug: PredictedBug | null;
}

export function issueTitle(bug: PredictedBug): string {
  return `[${bug.type}] ${bug.title}`;
}

export function renderBugIssueBody(pr: number, bug: PredictedBug): string {
  const fp = bugFingerprint(pr, bug);
  const steps = bug.repro
    .map((s, i) => `${i + 1}. **${s.kind}** \`${s.service}\` \`${s.target}\` — ${s.action}\n   - Bug looks like: ${s.expectBug}`)
    .join("\n");
  // Backticks are escaped inside the JSON so LLM text containing ``` can never close the fence early.
  const json = JSON.stringify(bug, null, 2).replace(/`/g, "\\u0060");
  return [
    bugMarker(pr, fp),
    `> 🐜 Predicted by **army-of-ants** for PR #${pr}. Verification runs after the PR is merged and deployed.`,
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
  return { pr: Number(m[1]), fp: m[2]!, bug };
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
