/**
 * SQLite persistence for the KB index: file hashes, line-ranged chunks, an FTS5
 * keyword index and a sqlite-vec vector index. Chunk ids are shared rowids
 * across `chunks`, `chunk_fts` and `chunk_vec`.
 */
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as sqliteVec from "sqlite-vec";
import type { Chunk } from "./kb-chunker.js";

type Db = Database.Database;

export interface StoredChunk {
  id: number;
  path: string;
  source: string;
  startLine: number;
  endLine: number;
  text: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, source TEXT NOT NULL, sha256 TEXT NOT NULL, mtime REAL NOT NULL);
CREATE INDEX IF NOT EXISTS files_source ON files(source);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS chunks_path ON chunks(path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(text);
`;

/** Little-endian float32 blob, the format sqlite-vec expects. */
function vecBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export class KbIndexStore {
  private constructor(private readonly db: Db) {}

  static open(dbPath: string, opts: { readonly?: boolean } = {}): KbIndexStore {
    if (!opts.readonly) mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath, { readonly: !!opts.readonly, fileMustExist: !!opts.readonly });
    try {
      sqliteVec.load(db);
      if (!opts.readonly) {
        db.pragma("journal_mode = WAL");
        db.exec(SCHEMA);
      }
    } catch (e) {
      db.close();
      throw e;
    }
    return new KbIndexStore(db);
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Wipes the index when the embedding model changed, since old vectors live in another space. Returns true if wiped. */
  ensureModel(model: string): boolean {
    const current = this.getMeta("embed_model");
    if (current === model) return false;
    this.db.transaction(() => {
      this.db.exec("DELETE FROM files; DELETE FROM chunks; DELETE FROM chunk_fts; DROP TABLE IF EXISTS chunk_vec;");
      this.db.prepare("DELETE FROM meta WHERE key = 'embed_dims'").run();
      this.setMeta("embed_model", model);
    })();
    return current !== undefined;
  }

  /** sha256 per indexed path for one source. */
  fileHashes(source: string): Map<string, string> {
    const rows = this.db.prepare("SELECT path, sha256 FROM files WHERE source = ?").all(source) as { path: string; sha256: string }[];
    return new Map(rows.map((r) => [r.path, r.sha256]));
  }

  indexedSources(): string[] {
    const rows = this.db.prepare("SELECT DISTINCT source FROM files").all() as { source: string }[];
    return rows.map((r) => r.source);
  }

  private ensureVecTable(dims: number): void {
    const known = this.getMeta("embed_dims");
    if (known === undefined) {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vec USING vec0(embedding float[${dims}])`);
      this.setMeta("embed_dims", String(dims));
    } else if (Number(known) !== dims) {
      throw new Error(`Embedding dims changed (${known} -> ${dims}) without a model change; delete the KB db to rebuild`);
    }
  }

  private deleteChunksOf(path: string): void {
    const ids = this.db.prepare("SELECT id FROM chunks WHERE path = ?").all(path) as { id: number }[];
    const hasVec = this.getMeta("embed_dims") !== undefined;
    const delFts = this.db.prepare("DELETE FROM chunk_fts WHERE rowid = ?");
    const delVec = hasVec ? this.db.prepare("DELETE FROM chunk_vec WHERE rowid = ?") : undefined;
    for (const { id } of ids) {
      delFts.run(BigInt(id));
      delVec?.run(BigInt(id));
    }
    this.db.prepare("DELETE FROM chunks WHERE path = ?").run(path);
  }

  /** Atomically replaces all chunks of `path` with freshly embedded ones. */
  replaceFile(file: { path: string; source: string; sha256: string; mtime: number }, chunks: Chunk[], vectors: Float32Array[]): void {
    if (chunks.length !== vectors.length) throw new Error(`chunk/vector count mismatch for ${file.path}`);
    this.db.transaction(() => {
      if (vectors[0]) this.ensureVecTable(vectors[0].length);
      this.deleteChunksOf(file.path);
      const insChunk = this.db.prepare("INSERT INTO chunks(path, source, start_line, end_line, text) VALUES (?, ?, ?, ?, ?)");
      const insFts = this.db.prepare("INSERT INTO chunk_fts(rowid, text) VALUES (?, ?)");
      const insVec = vectors[0] ? this.db.prepare("INSERT INTO chunk_vec(rowid, embedding) VALUES (?, ?)") : undefined;
      chunks.forEach((c, i) => {
        const id = BigInt(insChunk.run(file.path, file.source, c.startLine, c.endLine, c.text).lastInsertRowid);
        insFts.run(id, `${file.path}\n${c.text}`);
        insVec?.run(id, vecBlob(vectors[i]!));
      });
      this.db
        .prepare("INSERT INTO files(path, source, sha256, mtime) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET source = excluded.source, sha256 = excluded.sha256, mtime = excluded.mtime")
        .run(file.path, file.source, file.sha256, file.mtime);
    })();
  }

  deleteFile(path: string): void {
    this.db.transaction(() => {
      this.deleteChunksOf(path);
      this.db.prepare("DELETE FROM files WHERE path = ?").run(path);
    })();
  }

  /** Vector KNN; empty when nothing has been embedded yet. */
  knn(query: Float32Array, n: number): number[] {
    if (this.getMeta("embed_dims") !== String(query.length)) return [];
    const rows = this.db
      .prepare("SELECT rowid FROM chunk_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance")
      .all(vecBlob(query), BigInt(n)) as { rowid: number | bigint }[];
    return rows.map((r) => Number(r.rowid));
  }

  /** BM25 keyword search; `ftsQuery` must already be sanitized. */
  keyword(ftsQuery: string, n: number): number[] {
    const rows = this.db
      .prepare("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH ? ORDER BY bm25(chunk_fts) LIMIT ?")
      .all(ftsQuery, BigInt(n)) as { rowid: number | bigint }[];
    return rows.map((r) => Number(r.rowid));
  }

  chunksByIds(ids: number[]): Map<number, StoredChunk> {
    const stmt = this.db.prepare("SELECT id, path, source, start_line AS startLine, end_line AS endLine, text FROM chunks WHERE id = ?");
    const out = new Map<number, StoredChunk>();
    for (const id of ids) {
      const row = stmt.get(BigInt(id)) as StoredChunk | undefined;
      if (row) out.set(id, { ...row, id: Number(row.id) });
    }
    return out;
  }
}
