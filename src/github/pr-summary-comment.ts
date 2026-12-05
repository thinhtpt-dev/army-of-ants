/**
 * The single PR comment summarising predicted bugs. It is always re-rendered
 * from the issues themselves (labels = verdict state), so predict and verify
 * never need to parse or patch the previous comment text.
 */
import { LABELS, type PredictedBug, type Verification } from "../types.js";
import type { BugIssue } from "./bug-issues.js";
import { upsertOwnMarkerComment } from "./own-marker-comment.js";
import { crossRepoRef, repoSlug, type PrRef } from "./pr-ref.js";

export const PR_SUMMARY_MARKER = "<!-- aoa:pr-summary -->";

export type BugStatus = "predicted" | Verification["verdict"];

export interface SummaryEntry {
  issue: number;
  bug: PredictedBug;
  status: BugStatus;
}

/** Verdict labels win over `predicted`; confirmed is checked first because it is the most actionable. */
export function statusFromLabels(labels: string[]): BugStatus {
  if (labels.includes(LABELS.confirmed)) return "reproduced";
  if (labels.includes(LABELS.notReproduced)) return "not-reproduced";
  if (labels.includes(LABELS.needsHuman)) return "inconclusive";
  return "predicted";
}

export function summaryEntriesFromIssues(issues: BugIssue[]): SummaryEntry[] {
  return issues.flatMap((i) => (i.bug ? [{ issue: i.number, bug: i.bug, status: statusFromLabels(i.labels) }] : []));
}

/** PR repo the comment is posted on and the repo holding the issues; omitted means both are the same. */
export interface SummaryRepos {
  pr: string;
  issues: string;
}

function renderLine(e: SummaryEntry, repos?: SummaryRepos): string {
  const issue = repos ? crossRepoRef(repos.pr, repos.issues, e.issue) : `#${e.issue}`;
  const text = `${issue} ${e.bug.type} ${e.bug.service} ${e.bug.title} (${e.bug.severity})`;
  switch (e.status) {
    case "reproduced":
      return `- [x] ${text} — **confirmed**`;
    case "not-reproduced":
      return `- [ ] ~~${text}~~ — not reproduced (closed)`;
    case "inconclusive":
      return `- [?] ${text} — needs-human`;
    default:
      return `- [ ] ${text}`;
  }
}

export function renderPrSummary(entries: SummaryEntry[], repos?: SummaryRepos): string {
  const n = entries.length;
  const lines = [PR_SUMMARY_MARKER, `### 🐜 army-of-ants — ${n} predicted bug${n === 1 ? "" : "s"}`, ""];
  if (!n) lines.push("_No concrete bugs predicted for this PR._");
  else lines.push(...entries.map((e) => renderLine(e, repos)));
  const verified = entries.filter((e) => e.status !== "predicted").length;
  lines.push(
    "",
    verified
      ? `<sub>Verified ${verified}/${n} against deployed services. [x] confirmed · ~~struck~~ not reproduced · [?] needs a human.</sub>`
      : "<sub>Each bug is an issue with executable repro steps; they are re-run against the deployed services after merge (`aoa verify`).</sub>",
  );
  return lines.join("\n");
}

/** Creates the summary comment, or edits aoa's own one (marker + exact author login). */
export async function upsertPrSummaryComment(ref: PrRef, body: string): Promise<void> {
  await upsertOwnMarkerComment(repoSlug(ref), ref.number, PR_SUMMARY_MARKER, body);
}
