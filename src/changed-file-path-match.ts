/**
 * Decides whether a path (an evidence citation or a mirrored KB file) refers to one of
 * the PR's changed files. Paths are compared by trailing segments, because the same file
 * shows up under different roots: `services/orders/x.ts` in the PR, `shop/services/orders/x.ts`
 * in a git KB mirror, or a shortened `orders/x.ts` in a model citation.
 */

const norm = (p: string): string => p.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");

/** Strips quotes and a line suffix from a citation: `a/b.ts:42`, `a/b.ts:10-20`, `a/b.ts#L5`, `a/b.ts (line 3)`. */
export function evidencePath(citation: string): string {
  return norm(
    citation
      .replace(/[`"']/g, "")
      .replace(/\s*\(.*\)\s*$/, "")
      .replace(/#L\d+(?:-L?\d+)?$/i, "")
      .replace(/(?::\d+(?:[-–]\d+)?)+$/, ""),
  );
}

/**
 * True when `a` equals `b`, or the longer ends with "/" + the shorter and the shorter has
 * at least two segments (a bare `package.json` must not match every mirrored package.json).
 */
function sameFile(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.includes("/") && long.endsWith(`/${short}`);
}

/** Builds a matcher over the PR's changed files. */
export function changedFileMatcher(changedFiles: string[]): (path: string) => boolean {
  const changed = changedFiles.map(norm).filter(Boolean);
  return (path) => {
    const p = norm(path);
    return changed.some((c) => sameFile(p, c));
  };
}
