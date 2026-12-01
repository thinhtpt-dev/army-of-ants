/** Mirrors `local` sources by copying indexable files, and `git` sources via shallow clone/fetch. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, rmdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { KbSource } from "../types.js";
import { listAllFiles, walkIndexableFiles } from "./kb-file-filter.js";
import { kbLog } from "./kb-log.js";
import { runCommand } from "./kb-run-command.js";

type LocalSource = Extract<KbSource, { type: "local" }>;
type GitSource = Extract<KbSource, { type: "git" }>;

/** Removes now-empty directories bottom-up (never `root` itself). */
function pruneEmptyDirs(dir: string, root: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(join(dir, entry.name), root);
  }
  if (dir !== root && readdirSync(dir).length === 0) rmdirSync(dir);
}

/**
 * Copies indexable files from `source.path` into `dest`, rewriting only files whose
 * content changed (keeps mtimes stable) and deleting mirror files that vanished upstream.
 */
export function mirrorLocal(source: LocalSource, dest: string): void {
  if (!existsSync(source.path)) throw new Error(`local source "${source.name}": path not found: ${source.path}`);
  mkdirSync(dest, { recursive: true });
  const wanted = new Set(walkIndexableFiles(source.path, source.include).files);
  let copied = 0;
  for (const rel of wanted) {
    const from = join(source.path, rel);
    const to = join(dest, rel);
    const content = readFileSync(from);
    if (existsSync(to) && readFileSync(to).equals(content)) continue;
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, content);
    copied++;
  }
  // The mirror holds only files we copied, so anything not wanted is stale.
  let deleted = 0;
  for (const rel of listAllFiles(dest)) {
    if (!wanted.has(rel)) {
      rmSync(join(dest, rel));
      deleted++;
    }
  }
  pruneEmptyDirs(dest, dest);
  kbLog(`${source.name}: mirrored ${wanted.size} files (${copied} copied, ${deleted} deleted)`);
}

/** Shallow clone on first run; afterwards shallow fetch + hard reset to the fetched commit. */
export async function mirrorGit(source: GitSource, dest: string): Promise<void> {
  if (existsSync(dest) && !existsSync(join(dest, ".git"))) {
    kbLog(`${source.name}: ${dest} is not a git checkout, recreating`);
    rmSync(dest, { recursive: true, force: true });
  }
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true });
    kbLog(`${source.name}: cloning ${source.url}${source.ref ? ` @ ${source.ref}` : ""}`);
    const args = ["clone", "--depth", "1", ...(source.ref ? ["--branch", source.ref] : []), "--", source.url, dest];
    await runCommand("git", args);
    return;
  }
  kbLog(`${source.name}: fetching ${source.ref ?? "HEAD"}`);
  await runCommand("git", ["fetch", "--depth", "1", "origin", source.ref ?? "HEAD"], { cwd: dest });
  await runCommand("git", ["reset", "--hard", "FETCH_HEAD"], { cwd: dest });
}
