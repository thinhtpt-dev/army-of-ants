/**
 * Classifies a predicted bug's evidence citations against the PR's changed files and
 * the KB mirror. A citation counts as evidence outside the PR only when it resolves to
 * something real: a file in the KB mirror (KB-rooted, or repo-relative inside a mirrored
 * source) that is not one of the changed files. Free text
 * and unresolvable paths count as no evidence, so the needs-context gate fails closed.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sourcesMirroringRepo } from "./kb/kb-source-repo.js";
import type { KbSource } from "./types.js";

export interface EvidenceContext {
  /** The PR's changed files, relative to its repo root. */
  changedFiles: string[];
  /** owner/name of the PR's repo. */
  prRepo: string;
  sources: KbSource[];
  /** KB mirror root, or undefined when there is no mirror on this machine. */
  kbDir?: string;
}

export type EvidenceLocation = "in-diff" | "outside" | "unresolved";

const norm = (p: string): string => p.replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/**
 * Path-like tokens in one evidence entry: words containing a "/" or a file extension,
 * with any `:42`, `:10-20` or `#L5-L9` suffix removed. Handles `file L42`, `file lines 10-20`,
 * `file, line 42`, several paths in one entry, and quotes/backticks around them.
 */
export function citedPaths(entry: string): string[] {
  const out: string[] = [];
  for (const raw of entry.replace(/[`"'()[\]<>]/g, " ").split(/[\s,;]+/)) {
    const token = norm(raw.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/(?::\d+(?:[-–]\d+)?)+:?$/, "").replace(/[.:]+$/, ""));
    if (!token || /^\d/.test(token) || /^https?:/i.test(token)) continue;
    const pathLike = token.includes("/") ? /[A-Za-z]/.test(token) : /^[\w.@-]+\.[A-Za-z][\w]{0,9}$/.test(token);
    if (pathLike && !out.includes(token)) out.push(token);
  }
  return out;
}

export function evidenceClassifier(ctx: EvidenceContext): (path: string) => EvidenceLocation {
  const changed = new Set(ctx.changedFiles.map(norm).filter(Boolean));
  const changedBasenames = new Set([...changed].map(basename));
  const prSources = sourcesMirroringRepo(ctx.sources, ctx.prRepo);
  const sourceNames = new Set(ctx.sources.map((s) => s.name));
  const inKb = (p: string): boolean => ctx.kbDir !== undefined && existsSync(join(ctx.kbDir, p));

  return (raw) => {
    const p = norm(raw);
    if (changed.has(p)) return "in-diff";
    const slash = p.indexOf("/");
    const head = slash === -1 ? "" : p.slice(0, slash);
    if (sourceNames.has(head)) {
      // KB-rooted citation: only the PR repo's own mirror holds the changed files; the same
      // path in another source is a different repo's file, i.e. a consumer.
      if (prSources.has(head) && changed.has(p.slice(slash + 1))) return "in-diff";
      return inKb(p) ? "outside" : "unresolved";
    }
    // No source prefix: a repo-relative path (any root), a shortened suffix, or a bare file name.
    if (!p.includes("/")) return changedBasenames.has(p) ? "in-diff" : unresolvedOrKb(p);
    // Suffix matches need two segments on the shorter side, so `x/package.json` is not every package.json.
    for (const c of changed) if (c.endsWith(`/${p}`) || (c.includes("/") && p.endsWith(`/${c}`))) return "in-diff";
    return unresolvedOrKb(p);
  };

  function unresolvedOrKb(p: string): EvidenceLocation {
    if (inKb(p)) return "outside";
    // A repo-relative path to an unchanged file of a mirrored repo.
    for (const s of ctx.sources) if (s.type !== "issues" && inKb(join(s.name, p))) return "outside";
    return "unresolved";
  }
}

/** True when at least one citation of the bug resolves outside the PR's changed files. */
export function citesOutsideEvidence(evidence: string[], classify: (path: string) => EvidenceLocation): boolean {
  return evidence.some((e) => citedPaths(e).some((p) => classify(p) === "outside"));
}
