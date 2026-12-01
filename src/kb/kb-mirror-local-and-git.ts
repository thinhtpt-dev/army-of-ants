/** Mirrors `local` sources by copying indexable files, and `git` sources via shallow clone/fetch. */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, rmdirSync, readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { KbSource } from "../types.js";
import { gitUrlCredentialProblem } from "../url-credential-checks.js";
import { listAllFiles, walkIndexableFiles } from "./kb-file-filter.js";
import { kbLog } from "./kb-log.js";
import { redactUrlCredentials, runCommand } from "./kb-run-command.js";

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

/** Deletes a mirror dir, refusing anything that is not strictly inside `kbRoot`. */
export function removeMirrorDir(dest: string, kbRoot: string): void {
  const root = resolve(kbRoot);
  const target = resolve(dest);
  if (!target.startsWith(root + sep)) throw new Error(`refusing to delete ${target}: not inside the KB dir ${root}`);
  rmSync(target, { recursive: true, force: true });
}

/** True when the checkout's origin no longer matches the configured URL (repo moved or config changed). */
export function originUrlChanged(currentOrigin: string, configuredUrl: string): boolean {
  return currentOrigin.trim() !== configuredUrl.trim();
}

/**
 * Shallow clone on first run; afterwards shallow fetch + hard reset to the fetched
 * commit. If the configured URL changed, or the checkout's origin still carries
 * credentials from an older config, the old checkout is deleted and re-cloned.
 */
export async function mirrorGit(source: GitSource, dest: string, kbRoot: string = dirname(dest)): Promise<void> {
  if (existsSync(dest) && !existsSync(join(dest, ".git"))) {
    kbLog(`${source.name}: ${dest} is not a git checkout, recreating`);
    removeMirrorDir(dest, kbRoot);
  }
  if (existsSync(dest)) {
    const origin = await runCommand("git", ["remote", "get-url", "origin"], { cwd: dest }).catch(() => "");
    if (gitUrlCredentialProblem(origin)) {
      // An older config stored a credential in .git/config, which predict's model can read: start clean.
      kbLog(`${source.name}: existing checkout's origin (${redactUrlCredentials(origin.trim())}) holds credentials, re-cloning`);
      removeMirrorDir(dest, kbRoot);
    } else if (originUrlChanged(origin, source.url)) {
      kbLog(`${source.name}: origin changed (${redactUrlCredentials(origin.trim()) || "none"} -> ${redactUrlCredentials(source.url)}), re-cloning`);
      removeMirrorDir(dest, kbRoot);
    }
  }
  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true });
    kbLog(`${source.name}: cloning ${redactUrlCredentials(source.url)}${source.ref ? ` @ ${source.ref}` : ""}`);
    const args = ["clone", "--depth", "1", ...(source.ref ? ["--branch", source.ref] : []), "--", source.url, dest];
    await runCommand("git", args);
    return;
  }
  kbLog(`${source.name}: fetching ${source.ref ?? "HEAD"}`);
  await runCommand("git", ["fetch", "--depth", "1", "origin", source.ref ?? "HEAD"], { cwd: dest });
  await runCommand("git", ["reset", "--hard", "FETCH_HEAD"], { cwd: dest });
}
