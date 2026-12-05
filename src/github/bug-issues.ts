/**
 * CRUD for predicted-bug issues via gh. Every helper takes the issues repo (`owner/name`):
 * the PR's own repo by default, or the central `issues.repo` from config.
 */
import { z } from "zod";
import { LABELS } from "../types.js";
import { issueBelongsToPr, parseBugIssueBody, type ParsedBugIssue } from "./bug-issue-body.js";
import { runGh } from "./gh-cli.js";
import type { PrRef } from "./pr-ref.js";

/** One line per issue from the REST listing (`--jq`), PRs included so they can be skipped here. */
const GhIssueLineSchema = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable().transform((b) => b ?? ""),
  state: z.string().transform((s) => s.toUpperCase()),
  url: z.string(),
  labels: z.array(z.string()).default([]),
  /** GitHub's `state_reason`: "reopened" once a human reopened a closed issue. */
  stateReason: z.string().nullable().default(null),
  isPr: z.boolean(),
});

export interface BugIssue extends ParsedBugIssue {
  number: number;
  title: string;
  url: string;
  /** "OPEN" | "CLOSED". */
  state: string;
  labels: string[];
  /** GitHub's `state_reason` ("completed", "not_planned", "reopened") or null. */
  stateReason: string | null;
}

/** jq filter: one compact JSON object per issue across all pages. */
export const ISSUE_LIST_JQ = ".[] | {number, title, body, state, url: .html_url, labels: [.labels[].name], stateReason: .state_reason, isPr: (.pull_request != null)}";

export const issueListPath = (issuesRepo: string): string =>
  `repos/${issuesRepo}/issues?labels=${encodeURIComponent(LABELS.root)}&state=all&per_page=100`;

/** Parses the `--jq` line output from `issuesRepo`, drops pull requests and issues of other PRs. */
export function parseBugIssueLines(out: string, ref: PrRef, issuesRepo: string): BugIssue[] {
  const result: BugIssue[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const parsed = GhIssueLineSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`Unexpected gh issue listing entry: ${parsed.error.message}`);
    const i = parsed.data;
    if (i.isPr) continue;
    const meta = parseBugIssueBody(i.body);
    if (!meta || !issueBelongsToPr(meta, ref, issuesRepo)) continue;
    result.push({ ...meta, number: i.number, title: i.title, url: i.url, state: i.state, labels: i.labels, stateReason: i.stateReason });
  }
  return result.sort((a, b) => a.number - b.number);
}

/**
 * Lists every aoa issue in `issuesRepo` belonging to PR `ref`, open or closed, paging
 * through all `bug-first` issues (no fixed cap). GitHub search does not index HTML
 * comments reliably, so the hidden marker is matched locally.
 */
export async function listBugIssuesForPr(issuesRepo: string, ref: PrRef): Promise<BugIssue[]> {
  const out = await runGh(["api", "--paginate", issueListPath(issuesRepo), "--jq", ISSUE_LIST_JQ], { timeoutMs: 300_000 });
  return parseBugIssueLines(out, ref, issuesRepo);
}

/** Creates an issue and returns its number (parsed from the URL gh prints). */
export async function createIssue(issuesRepo: string, title: string, body: string, labels: string[]): Promise<number> {
  const out = await runGh(
    ["issue", "create", "-R", issuesRepo, "--title", title, "--body-file", "-", "--label", labels.join(",")],
    { input: body },
  );
  const m = /\/issues\/(\d+)\s*$/.exec(out.trim());
  if (!m) throw new Error(`Could not parse issue number from gh output: ${out.trim()}`);
  return Number(m[1]);
}

export async function updateIssue(
  issuesRepo: string, issue: number, title: string, body: string, addLabels: string[], removeLabels: string[] = [],
): Promise<void> {
  const args = ["issue", "edit", String(issue), "-R", issuesRepo, "--title", title, "--body-file", "-"];
  if (addLabels.length) args.push("--add-label", addLabels.join(","));
  if (removeLabels.length) args.push("--remove-label", removeLabels.join(","));
  await runGh(args, { input: body });
}

/** Closes as "not planned" (the verdict comment is posted separately, before the labels change). */
export async function closeIssue(issuesRepo: string, issue: number): Promise<void> {
  await runGh(["issue", "close", String(issue), "-R", issuesRepo, "--reason", "not planned"]);
}

/** jq filter: one compact JSON object per issue event (oldest first), across all pages. */
export const ISSUE_EVENT_JQ = ".[] | {event, label: .label.name}";

/**
 * Whether a verdict was recorded after the issue's last reopen, given its events oldest first:
 * `verdictLabel` added, or `pendingLabel` removed (a re-verify that keeps an existing verdict
 * label only removes `predicted`, and GitHub records no event for a label already present).
 * `state_reason` stays "reopened" while the issue is open, even after later label changes,
 * so the event order is what tells a fresh verdict apart from a human's reopen.
 */
export function verdictSinceLastReopen(events: Array<{ event: string; label?: string | null }>, verdictLabel: string, pendingLabel: string): boolean {
  let fresh = false;
  for (const e of events) {
    if (e.event === "reopened") fresh = false;
    else if ((e.event === "labeled" && e.label === verdictLabel) || (e.event === "unlabeled" && e.label === pendingLabel)) fresh = true;
  }
  return fresh;
}

/** Events of one issue, oldest first, as `{event, label}`. */
export async function listIssueEvents(issuesRepo: string, number: number): Promise<Array<{ event: string; label?: string | null }>> {
  const out = await runGh(["api", "--paginate", `repos/${issuesRepo}/issues/${number}/events?per_page=100`, "--jq", ISSUE_EVENT_JQ]);
  return out.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { event: string; label?: string | null });
}
