/**
 * Classifies a predicted bug's evidence citations against the PR's changed files and
 * the KB mirror. A citation counts as evidence outside the PR only when it resolves to
 * something real: a file in the KB mirror (KB-rooted, absolute under the mirror, or
 * repo-relative inside a mirrored source) that is not one of the changed files. Free text,
 * unresolvable paths and paths with `..` count as no evidence, so the gate fails closed.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sameTrailingPath, sourcesMirroringRepo, sourcesOfUnknownRepo } from "./kb/kb-source-repo.js";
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

const slashes = (p: string): string => p.replace(/\\/g, "/");
const norm = (p: string): string => slashes(p).replace(/^\.?\/+/, "").replace(/\/+$/, "");
const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/**
 * Path-like tokens in one evidence entry: words containing a "/" or a file extension,
 * with any `:42`, `:10-20` or `#L5-L9` suffix removed. Handles `file L42`, `file lines 10-20`,
 * `file, line 42`, several paths in one entry, and quotes/backticks around them. Leading
 * `/` and `~` are kept so absolute KB paths can be recognised.
 */
export function citedPaths(entry: string): string[] {
  const out: string[] = [];
  for (const raw of entry.replace(/[`"'()[\]<>]/g, " ").split(/[\s,;]+/)) {
    const token = slashes(raw.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/(?::\d+(?:[-–]\d+)?)+:?$/, "").replace(/[.:]+$/, "")).replace(/\/+$/, "");
    if (!token || /^\d/.test(token) || /^https?:/i.test(token)) continue;
    const pathLike = token.includes("/") ? /[A-Za-z]/.test(token) : /^[\w.@-]+\.[A-Za-z][\w]{0,9}$/.test(token);
    if (pathLike && !out.includes(token)) out.push(token);
  }
  return out;
}

/** The KB dir as the model may spell it: as configured, resolved (macOS /var -> /private/var) and `~/...`. */
function kbDirPrefixes(kbDir: string | undefined): string[] {
  if (kbDir === undefined) return [];
  const forms = new Set([slashes(kbDir)]);
  try {
    forms.add(slashes(realpathSync(kbDir)));
  } catch {
    // mirror missing: only the configured spelling can appear
  }
  const home = slashes(homedir()).replace(/\/+$/, "");
  for (const f of [...forms]) if (home && f.startsWith(`${home}/`)) forms.add(`~${f.slice(home.length)}`);
  return [...forms].map((f) => f.replace(/\/+$/, "")).filter(Boolean);
}

export function evidenceClassifier(ctx: EvidenceContext): (path: string) => EvidenceLocation {
  const changed = new Set(ctx.changedFiles.map(norm).filter(Boolean));
  const changedBasenames = new Set([...changed].map(basename));
  const prSources = sourcesMirroringRepo(ctx.sources, ctx.prRepo);
  const unknownRepo = sourcesOfUnknownRepo(ctx.sources);
  const sourceNames = new Set(ctx.sources.map((s) => s.name));
  const prefixes = kbDirPrefixes(ctx.kbDir);
  const inKb = (p: string): boolean => ctx.kbDir !== undefined && existsSync(join(ctx.kbDir, p));

  return (raw) => {
    let path = slashes(raw);
    const under = prefixes.find((pre) => path.startsWith(`${pre}/`));
    if (under) path = path.slice(under.length + 1);
    const p = norm(path);
    // `..` could walk out of the mirror; such a citation proves nothing.
    if (!p || p.split("/").includes("..")) return "unresolved";
    if (changed.has(p)) return "in-diff";
    const slash = p.indexOf("/");
    const head = slash === -1 ? "" : p.slice(0, slash);
    if (sourceNames.has(head)) {
      const rest = p.slice(slash + 1);
      // Only the PR repo's own mirror holds the changed files. A local source of unknown repo
      // may be that mirror (or a sub-folder of it), so it is matched by trailing path. The same
      // path in a source of another known repo is a different repo's file: a consumer.
      if (prSources.has(head) && changed.has(rest)) return "in-diff";
      if (unknownRepo.has(head) && [...changed].some((c) => sameTrailingPath(rest, c))) return "in-diff";
      return inKb(p) ? "outside" : "unresolved";
    }
    // An absolute path outside the mirror is not KB evidence.
    if (under === undefined && /^(?:\/|~)/.test(path)) return "unresolved";
    // No source prefix: a repo-relative path (any root), a shortened suffix, or a bare file name.
    if (!p.includes("/")) return changedBasenames.has(p) ? "in-diff" : unresolvedOrKb(p);
    // Suffix matches need two segments on the shorter side, so `x/package.json` is not every package.json.
    for (const c of changed) if (c.endsWith(`/${p}`) || (c.includes("/") && p.endsWith(`/${c}`))) return "in-diff";
    return unresolvedOrKb(p);
  };

  function unresolvedOrKb(p: string): EvidenceLocation {
    if (inKb(p)) return "outside";
    // A repo-relative path to an unchanged file of a mirrored repo.
    for (const s of ctx.sources) {
      if (s.type === "issues" || !inKb(join(s.name, p))) continue;
      // Fail closed for a source that may be the PR's own repo.
      if (unknownRepo.has(s.name) && [...changed].some((c) => sameTrailingPath(p, c))) return "in-diff";
      return "outside";
    }
    return "unresolved";
  }
}

/** True when at least one citation of the bug resolves outside the PR's changed files. */
export function citesOutsideEvidence(evidence: string[], classify: (path: string) => EvidenceLocation): boolean {
  return evidence.some((e) => citedPaths(e).some((p) => classify(p) === "outside"));
}
