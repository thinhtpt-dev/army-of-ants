/**
 * Which GitHub repo (owner/name) a KB source mirrors, so predict can tell the PR's own
 * repo apart from other repos that happen to share file paths (`src/api/orders.ts`).
 */
import type { KbSource } from "../types.js";

/**
 * owner/name from a git URL: `https://host/owner/name(.git)`, `ssh://git@host/owner/name`,
 * `git@host:owner/name.git` or `file:///x/owner/name`. Undefined when it has fewer than two segments.
 */
export function repoFromGitUrl(url: string): string | undefined {
  const path = url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") // scheme://host
    .replace(/^[^@/]+@[^:/]+:/, "") // scp-like git@host:
    .replace(/[?#].*$/, "")
    .replace(/\.git\/?$/i, "")
    .replace(/\/+$/, "");
  const parts = path.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts.at(-2)}/${parts.at(-1)}` : undefined;
}

/** owner/name a local or git source mirrors (explicit `repo` wins); issue sources mirror no code. */
export function sourceRepo(source: KbSource): string | undefined {
  if (source.type === "issues") return undefined;
  if (source.repo) return source.repo;
  return source.type === "git" ? repoFromGitUrl(source.url) : undefined;
}

/** Names of the sources that mirror `repo` (case-insensitive owner/name). */
export function sourcesMirroringRepo(sources: KbSource[], repo: string): Set<string> {
  const want = repo.toLowerCase();
  return new Set(sources.filter((s) => sourceRepo(s)?.toLowerCase() === want).map((s) => s.name));
}

/**
 * Local sources without `repo` may be a checkout of the PR's repo, or a sub-folder of it
 * (docs). Predict fails closed for them: their files are matched to the changed files by
 * trailing path, as if they could be the PR's own files.
 */
export function sourcesOfUnknownRepo(sources: KbSource[]): Set<string> {
  return new Set(sources.filter((s) => s.type === "local" && !s.repo).map((s) => s.name));
}

/** True when `a` and `b` are equal or one ends with "/" + the other (any segment count). */
export function sameTrailingPath(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
