/** Hybrid KB search: vector KNN + FTS5 bm25, merged with reciprocal rank fusion. */
import { existsSync } from "node:fs";
import type { KbHit, ResolvedConfig } from "../types.js";
import { getDefaultEmbedder, type Embedder } from "./kb-embedder.js";
import { KbIndexStore } from "./kb-index-store.js";
import { kbLog } from "./kb-log.js";

/** Standard RRF damping constant. */
const RRF_K = 60;
const MAX_FTS_TOKENS = 32;

/** Turns free text into a safe FTS5 query: unique word tokens, each quoted, OR-ed. Empty string when no tokens. */
export function toFtsQuery(query: string): string {
  const tokens = [...new Set((query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []))].slice(0, MAX_FTS_TOKENS);
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** Reciprocal rank fusion over ranked id lists; returns ids with fused scores, best first. */
export function reciprocalRankFusion(lists: number[][]): { id: number; score: number }[] {
  const scores = new Map<number, number>();
  for (const list of lists) list.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1)));
  return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || a.id - b.id);
}

/** Hybrid search: vector top-k merged with keyword (FTS) hits. Returns [] when the KB DB does not exist. */
export async function searchKb(cfg: ResolvedConfig, query: string, k: number): Promise<KbHit[]> {
  return searchKbWithEmbedder(cfg, query, k, getDefaultEmbedder());
}

export async function searchKbWithEmbedder(cfg: ResolvedConfig, query: string, k: number, embedder: Embedder): Promise<KbHit[]> {
  if (!existsSync(cfg.dbPath) || !Number.isFinite(k) || k <= 0 || query.trim() === "") return [];
  const limit = Math.floor(k);
  const store = KbIndexStore.open(cfg.dbPath, { readonly: true });
  try {
    const candidates = limit * 2;
    let vectorIds: number[] = [];
    if (store.getMeta("embed_model") === embedder.model) {
      try {
        const [vec] = await embedder.embed([query]);
        if (vec) vectorIds = store.knn(vec, candidates);
      } catch (e) {
        // Keyword search still yields useful hits when the model cannot load (e.g. offline first run).
        kbLog(`vector search unavailable, using keyword only: ${e instanceof Error ? e.message : String(e)}`);
      }
    } else {
      kbLog(`index was built with a different embedding model; run "aoa kb sync". Using keyword search only`);
    }
    const fts = toFtsQuery(query);
    const keywordIds = fts ? store.keyword(fts, candidates) : [];
    const fused = reciprocalRankFusion([vectorIds, keywordIds]).slice(0, limit);
    const chunks = store.chunksByIds(fused.map((f) => f.id));
    return fused.flatMap(({ id, score }) => {
      const c = chunks.get(id);
      return c ? [{ source: c.source, file: c.path, startLine: c.startLine, endLine: c.endLine, text: c.text, score }] : [];
    });
  } finally {
    store.close();
  }
}
