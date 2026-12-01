/**
 * Decides which files of a mirrored source are worth indexing and walks a
 * directory tree applying those rules (include globs, skipped dirs, size cap, binary sniff).
 */
import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";

export const DEFAULT_EXTENSIONS = new Set([
  ".md", ".mdx", ".txt", ".ts", ".tsx", ".js", ".jsx", ".json", ".yml", ".yaml",
  ".py", ".go", ".java", ".sql", ".graphql", ".proto", ".openapi",
]);
export const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build"]);
export const MAX_FILE_BYTES = 512 * 1024;

export interface WalkResult {
  /** Paths relative to the walked root, always "/"-separated. */
  files: string[];
  /** Candidate files rejected for size or binary content. */
  skipped: number;
}

/** Converts a glob (`**`, `*`, `?`, `{a,b}`) to an anchored RegExp over "/"-separated paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // "**/" matches zero or more directories; bare "**" matches anything.
        if (glob[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") re += "(?:";
    else if (c === "}") re += ")";
    else if (c === ",") re += "|";
    else re += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function makeFileMatcher(include?: string[]): (relPath: string) => boolean {
  if (include && include.length > 0) {
    const patterns = include.map(globToRegExp);
    return (p) => patterns.some((re) => re.test(p));
  }
  return (p) => DEFAULT_EXTENSIONS.has(extname(p).toLowerCase());
}

/** True when the first 8 KiB contain a NUL byte — a cheap, reliable binary heuristic. */
export function looksBinary(absPath: string): boolean {
  const fd = openSync(absPath, "r");
  try {
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

/** Recursively lists indexable files under `root`. Symlinks are not followed. */
export function walkIndexableFiles(root: string, include?: string[]): WalkResult {
  const matches = makeFileMatcher(include);
  const files: string[] = [];
  let skipped = 0;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = relative(root, abs).split(sep).join("/");
      if (!matches(rel)) continue;
      if (statSync(abs).size > MAX_FILE_BYTES || looksBinary(abs)) { skipped++; continue; }
      files.push(rel);
    }
  };
  visit(root);
  files.sort();
  return { files, skipped };
}

/** Every regular file under `root` (relative, "/"-separated), with no filtering. */
export function listAllFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(relative(root, abs).split(sep).join("/"));
    }
  };
  visit(root);
  return out;
}
