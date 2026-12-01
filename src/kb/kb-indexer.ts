/**
 * Incremental indexer for one mirrored source: hashes every indexable file,
 * re-chunks and re-embeds only changed files, and drops files that disappeared.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { chunkText, type Chunk } from "./kb-chunker.js";
import type { Embedder } from "./kb-embedder.js";
import { walkIndexableFiles } from "./kb-file-filter.js";
import type { KbIndexStore } from "./kb-index-store.js";
import { kbLog } from "./kb-log.js";

export interface SourceIndexStats {
  files: number;
  indexed: number;
  removed: number;
  skipped: number;
}

interface PendingFile {
  path: string;
  sha256: string;
  mtime: number;
  chunks: Chunk[];
}

/** Flush embeddings once this many chunks are queued, so small files share model batches. */
const EMBED_FLUSH_CHUNKS = 64;

export async function indexSource(
  store: KbIndexStore,
  embedder: Embedder,
  opts: { kbDir: string; sourceName: string; include?: string[] },
): Promise<SourceIndexStats> {
  const { kbDir, sourceName } = opts;
  const root = join(kbDir, sourceName);
  const { files, skipped } = existsSync(root) ? walkIndexableFiles(root, opts.include) : { files: [], skipped: 0 };
  const known = store.fileHashes(sourceName);
  const seen = new Set<string>();

  let pending: PendingFile[] = [];
  let pendingChunks = 0;
  let indexed = 0;
  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const texts = pending.flatMap((f) => f.chunks.map((c) => `${f.path}\n${c.text}`));
    const vectors = await embedder.embed(texts);
    if (vectors.length !== texts.length) throw new Error(`embedder returned ${vectors.length} vectors for ${texts.length} texts`);
    let offset = 0;
    for (const f of pending) {
      store.replaceFile({ path: f.path, source: sourceName, sha256: f.sha256, mtime: f.mtime }, f.chunks, vectors.slice(offset, offset + f.chunks.length));
      offset += f.chunks.length;
    }
    indexed += pending.length;
    kbLog(`${sourceName}: indexed ${indexed} changed files so far`);
    pending = [];
    pendingChunks = 0;
  };

  for (const rel of files) {
    const path = `${sourceName}/${rel}`;
    seen.add(path);
    const abs = join(root, rel);
    const content = readFileSync(abs);
    const sha256 = createHash("sha256").update(content).digest("hex");
    if (known.get(path) === sha256) continue;
    pending.push({ path, sha256, mtime: statSync(abs).mtimeMs, chunks: chunkText(content.toString("utf8")) });
    pendingChunks += pending[pending.length - 1]!.chunks.length;
    if (pendingChunks >= EMBED_FLUSH_CHUNKS) await flush();
  }
  await flush();

  let removed = 0;
  for (const path of known.keys()) {
    if (seen.has(path)) continue;
    store.deleteFile(path);
    removed++;
  }
  return { files: files.length, indexed, removed, skipped };
}
