/** Mirrors closed GitHub issues (per configured label) into one markdown file per issue via the `gh` CLI. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { KbSource } from "../types.js";
import { kbLog } from "./kb-log.js";
import { runCommand } from "./kb-run-command.js";

type IssuesSource = Extract<KbSource, { type: "issues" }>;

const IssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  labels: z.array(z.object({ name: z.string() })).default([]),
  closedAt: z.string().nullable().optional(),
  url: z.string(),
});
export type GhIssue = z.infer<typeof IssueSchema>;

const ISSUE_FIELDS = "number,title,body,labels,closedAt,url";
const ISSUE_FILE = /^issue-\d+\.md$/;

export function renderIssueMarkdown(issue: GhIssue): string {
  const labels = issue.labels.map((l) => l.name).join(", ") || "(none)";
  return [
    `# #${issue.number}: ${issue.title}`,
    "",
    `- url: ${issue.url}`,
    `- labels: ${labels}`,
    `- closedAt: ${issue.closedAt ?? "unknown"}`,
    "",
    (issue.body ?? "").trim() || "(no description)",
    "",
  ].join("\n");
}

async function listClosedIssues(repo: string, label: string | undefined, limit: number): Promise<GhIssue[]> {
  const args = ["issue", "list", "-R", repo, "--state", "closed", "--limit", String(limit), "--json", ISSUE_FIELDS];
  if (label) args.push("--label", label);
  const raw = await runCommand("gh", args);
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`gh issue list -R ${repo}: non-JSON output`);
  }
  const parsed = z.array(IssueSchema).safeParse(json);
  if (!parsed.success) throw new Error(`gh issue list -R ${repo}: unexpected shape: ${parsed.error.message}`);
  return parsed.data;
}

/** Fetches issues for every label (union by number), writes changed files, removes files for issues no longer listed. */
export async function mirrorIssues(source: IssuesSource, dest: string): Promise<void> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(source.repo)) throw new Error(`issues source "${source.name}": repo must be owner/name, got "${source.repo}"`);
  const labels: (string | undefined)[] = source.labels.length > 0 ? source.labels : [undefined];
  const byNumber = new Map<number, GhIssue>();
  for (const label of labels) {
    const issues = await listClosedIssues(source.repo, label, source.limit);
    kbLog(`${source.name}: ${issues.length} closed issues${label ? ` labelled "${label}"` : ""} in ${source.repo}`);
    for (const issue of issues) byNumber.set(issue.number, issue);
  }
  mkdirSync(dest, { recursive: true });
  const keep = new Set<string>();
  for (const issue of byNumber.values()) {
    const name = `issue-${issue.number}.md`;
    keep.add(name);
    const file = join(dest, name);
    const content = renderIssueMarkdown(issue);
    if (!existsSync(file) || readFileSync(file, "utf8") !== content) writeFileSync(file, content);
  }
  for (const name of readdirSync(dest)) {
    if (ISSUE_FILE.test(name) && !keep.has(name)) rmSync(join(dest, name));
  }
}
