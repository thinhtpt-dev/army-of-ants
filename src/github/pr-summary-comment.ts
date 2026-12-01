/**
 * The single PR comment summarising predicted bugs. It is always re-rendered
 * from the issues themselves (labels = verdict state), so predict and verify
 * never need to parse or patch the previous comment text.
 */
import { LABELS, type PredictedBug, type Verification } from "../types.js";
import type { BugIssue } from "./bug-issues.js";
import { runGh } from "./gh-cli.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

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

function renderLine(e: SummaryEntry): string {
  const text = `#${e.issue} ${e.bug.type} ${e.bug.service} ${e.bug.title} (${e.bug.severity})`;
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

export function renderPrSummary(entries: SummaryEntry[]): string {
  const n = entries.length;
  const lines = [PR_SUMMARY_MARKER, `### 🐜 army-of-ants — ${n} predicted bug${n === 1 ? "" : "s"}`, ""];
  if (!n) lines.push("_No concrete bugs predicted for this PR._");
  else lines.push(...entries.map(renderLine));
  const verified = entries.filter((e) => e.status !== "predicted").length;
  lines.push(
    "",
    verified
      ? `<sub>Verified ${verified}/${n} against deployed services. [x] confirmed · ~~struck~~ not reproduced · [?] needs a human.</sub>`
      : "<sub>Each bug is an issue with executable repro steps; they are re-run against the deployed services after merge (`aoa verify`).</sub>",
  );
  return lines.join("\n");
}

/** Who aoa posts as: a user login, or (for app/Actions tokens that cannot read /user) any bot account. */
export type CommentAuthor = { login: string } | { bot: true };

let cachedAuthor: Promise<CommentAuthor> | undefined;

/** `gh api user` once per process; installation tokens get 403 there, so fall back to "a bot". */
export function currentCommentAuthor(): Promise<CommentAuthor> {
  cachedAuthor ??= runGh(["api", "user", "--jq", ".login"]).then(
    (out): CommentAuthor => {
      const login = out.trim();
      if (!login) throw new Error("gh api user returned an empty login");
      return { login };
    },
    (e: unknown): CommentAuthor => {
      // Only the "integration token" answer means "we are an app"; anything else (network, auth) is a real error.
      if (/HTTP 403|Resource not accessible by integration/i.test(String(e))) return { bot: true };
      cachedAuthor = undefined;
      throw e;
    },
  );
  return cachedAuthor;
}

/**
 * Picks the last marker comment written by `author` from `--jq` line output.
 * Comments by anyone else are ignored even if they carry the marker.
 */
export function findOwnSummaryCommentId(out: string, author: CommentAuthor): number | undefined {
  let found: number | undefined;
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const c = JSON.parse(line) as { id: number; body: string | null; login: string | null; type: string | null };
    if (!c.body?.includes(PR_SUMMARY_MARKER)) continue;
    const mine = "login" in author ? c.login === author.login : c.type === "Bot";
    if (mine) found = c.id;
  }
  return found;
}

/** Creates the summary comment, or edits aoa's own existing one carrying the marker. */
export async function upsertPrSummaryComment(ref: PrRef, body: string): Promise<void> {
  const base = `repos/${repoSlug(ref)}/issues/${ref.number}/comments`;
  const author = await currentCommentAuthor();
  // --jq '.[]' emits one compact JSON object per line across all pages.
  const out = await runGh(["api", base, "--paginate", "--jq", ".[] | {id, body, login: .user.login, type: .user.type}"]);
  const existingId = findOwnSummaryCommentId(out, author);
  const input = JSON.stringify({ body });
  if (existingId !== undefined) {
    await runGh(["api", "-X", "PATCH", `repos/${repoSlug(ref)}/issues/comments/${existingId}`, "--input", "-"], { input });
  } else {
    await runGh(["api", "-X", "POST", base, "--input", "-"], { input });
  }
}
