/** CRUD for predicted-bug issues via gh. Issues always live in the PR's repo. */
import { z } from "zod";
import { LABELS } from "../types.js";
import { parseBugIssueBody, type ParsedBugIssue } from "./bug-issue-body.js";
import { runGh, runGhJson } from "./gh-cli.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

const GhIssueSchema = z.object({
  number: z.number(),
  title: z.string(),
  body: z.string().nullable().transform((b) => b ?? ""),
  state: z.string(),
  url: z.string(),
  labels: z.array(z.object({ name: z.string() })).default([]),
});

export interface BugIssue extends ParsedBugIssue {
  number: number;
  title: string;
  url: string;
  /** "OPEN" | "CLOSED" as reported by gh. */
  state: string;
  labels: string[];
}

/**
 * Lists every aoa issue belonging to one PR, open or closed. GitHub search does
 * not index HTML comments reliably, so we list by the root label and filter on
 * the hidden marker locally — exact and cheap at bug-first volumes.
 */
export async function listBugIssuesForPr(ref: PrRef): Promise<BugIssue[]> {
  const raw = await runGhJson<unknown>([
    "issue", "list", "-R", repoSlug(ref), "--label", LABELS.root, "--state", "all",
    "--limit", "1000", "--json", "number,title,body,state,url,labels",
  ]);
  const parsed = z.array(GhIssueSchema).safeParse(raw);
  if (!parsed.success) throw new Error(`Unexpected gh issue list output: ${parsed.error.message}`);
  const out: BugIssue[] = [];
  for (const i of parsed.data) {
    const meta = parseBugIssueBody(i.body);
    if (!meta || meta.pr !== ref.number) continue;
    out.push({ ...meta, number: i.number, title: i.title, url: i.url, state: i.state, labels: i.labels.map((l) => l.name) });
  }
  return out.sort((a, b) => a.number - b.number);
}

/** Creates an issue and returns its number (parsed from the URL gh prints). */
export async function createIssue(ref: PrRef, title: string, body: string, labels: string[]): Promise<number> {
  const out = await runGh(
    ["issue", "create", "-R", repoSlug(ref), "--title", title, "--body-file", "-", "--label", labels.join(",")],
    { input: body },
  );
  const m = /\/issues\/(\d+)\s*$/.exec(out.trim());
  if (!m) throw new Error(`Could not parse issue number from gh output: ${out.trim()}`);
  return Number(m[1]);
}

export async function updateIssue(ref: PrRef, issue: number, title: string, body: string, addLabels: string[]): Promise<void> {
  const args = ["issue", "edit", String(issue), "-R", repoSlug(ref), "--title", title, "--body-file", "-"];
  if (addLabels.length) args.push("--add-label", addLabels.join(","));
  await runGh(args, { input: body });
}

export async function commentOnIssue(ref: PrRef, issue: number, body: string): Promise<void> {
  await runGh(["issue", "comment", String(issue), "-R", repoSlug(ref), "--body-file", "-"], { input: body });
}

/**
 * Comments then closes as "not planned". The comment goes via stdin rather than
 * `gh issue close --comment` so long observation logs never hit argv limits.
 */
export async function closeIssueWithComment(ref: PrRef, issue: number, comment: string): Promise<void> {
  await commentOnIssue(ref, issue, comment);
  await runGh(["issue", "close", String(issue), "-R", repoSlug(ref), "--reason", "not planned"]);
}
