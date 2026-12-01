/** `aoa kb sync`: mirror every configured source into kbDir, then incrementally index it. */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { KbSource, ResolvedConfig } from "../types.js";
import { getDefaultEmbedder, type Embedder } from "./kb-embedder.js";
import { KbIndexStore } from "./kb-index-store.js";
import { indexSource } from "./kb-indexer.js";
import { kbLog } from "./kb-log.js";
import { mirrorIssues } from "./kb-mirror-issues.js";
import { mirrorGit, mirrorLocal, removeMirrorDir } from "./kb-mirror-local-and-git.js";

export interface SyncReport { sources: { name: string; files: number; indexed: number; removed: number; skipped: number }[]; durationMs: number }

const SAFE_SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validateSourceNames(sources: KbSource[]): void {
  const seen = new Set<string>();
  for (const s of sources) {
    if (!SAFE_SOURCE_NAME.test(s.name)) throw new Error(`KB source name "${s.name}" must match ${SAFE_SOURCE_NAME} (it becomes a directory name)`);
    if (seen.has(s.name)) throw new Error(`Duplicate KB source name "${s.name}"`);
    seen.add(s.name);
  }
}

async function mirrorSource(source: KbSource, dest: string, kbDir: string): Promise<void> {
  switch (source.type) {
    case "local": return mirrorLocal(source, dest);
    case "git": return mirrorGit(source, dest, kbDir);
    case "issues": return mirrorIssues(source, dest);
  }
}

/**
 * Deletes everything under kbDir that is not a configured source's mirror: predict's
 * model can Read/Grep all of kbDir, so a deconfigured source must not stay readable.
 */
function removeUnconfiguredMirrors(kbDir: string, configured: Set<string>): void {
  if (!existsSync(kbDir)) return;
  for (const entry of readdirSync(kbDir)) {
    if (configured.has(entry)) continue;
    kbLog(`${entry}: no longer configured, deleting its mirror`);
    removeMirrorDir(join(kbDir, entry), kbDir);
  }
}

export async function syncKb(cfg: ResolvedConfig): Promise<SyncReport> {
  return syncKbWithEmbedder(cfg, getDefaultEmbedder());
}

/**
 * Same as syncKb with an explicit embedder (tests inject a deterministic one).
 * A failing source is logged and skipped so the others still sync; the call then
 * throws listing every failure, after all healthy sources have been indexed.
 */
export async function syncKbWithEmbedder(cfg: ResolvedConfig, embedder: Embedder): Promise<SyncReport> {
  const started = Date.now();
  const sources = cfg.kb.sources;
  validateSourceNames(sources);
  const store = KbIndexStore.open(cfg.dbPath);
  const report: SyncReport = { sources: [], durationMs: 0 };
  const failures: string[] = [];
  try {
    if (store.ensureModel(embedder.model)) kbLog(`embedding model changed to ${embedder.model}; re-indexing everything`);
    const configured = new Set(sources.map((s) => s.name));
    for (const stale of store.indexedSources().filter((s) => !configured.has(s))) {
      kbLog(`${stale}: no longer configured, dropping from index`);
      for (const path of store.fileHashes(stale).keys()) store.deleteFile(path);
    }
    removeUnconfiguredMirrors(cfg.kbDir, configured);
    for (const source of sources) {
      try {
        kbLog(`${source.name}: syncing ${source.type} source`);
        await mirrorSource(source, join(cfg.kbDir, source.name), cfg.kbDir);
        const include = source.type === "issues" ? undefined : source.include;
        const stats = await indexSource(store, embedder, { kbDir: cfg.kbDir, sourceName: source.name, include });
        kbLog(`${source.name}: ${stats.files} files, ${stats.indexed} indexed, ${stats.removed} removed, ${stats.skipped} skipped`);
        report.sources.push({ name: source.name, ...stats });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        kbLog(`${source.name}: FAILED: ${msg}`);
        failures.push(`${source.name}: ${msg}`);
      }
    }
  } finally {
    store.close();
  }
  report.durationMs = Date.now() - started;
  if (failures.length > 0) throw new Error(`KB sync failed for ${failures.length} source(s):\n${failures.join("\n")}`);
  return report;
}
