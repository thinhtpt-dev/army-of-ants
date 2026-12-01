/** Deterministic bag-of-words embedder for tests: hashes tokens into 384 buckets, L2-normalized. */
import type { Embedder } from "../../src/kb/kb-embedder.js";

export const FAKE_DIMS = 384;

export function createFakeEmbedder(): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: "fake-bow-384",
    calls,
    async embed(texts: string[]) {
      calls.push(texts);
      return texts.map((t) => {
        const v = new Float32Array(FAKE_DIMS);
        for (const tok of t.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
          let h = 2166136261;
          for (let i = 0; i < tok.length; i++) h = Math.imul(h ^ tok.charCodeAt(i), 16777619);
          v[(h >>> 0) % FAKE_DIMS]! += 1;
        }
        const norm = Math.hypot(...v) || 1;
        return v.map((x) => x / norm);
      });
    },
  };
}
