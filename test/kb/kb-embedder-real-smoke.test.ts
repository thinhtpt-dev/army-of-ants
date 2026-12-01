/** Real transformers.js embedding smoke test (downloads ~130MB once). Run with AOA_REAL_EMBED=1. */
import { describe, expect, it } from "vitest";
import { createTransformersEmbedder } from "../../src/kb/kb-embedder.js";

const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe.skipIf(process.env.AOA_REAL_EMBED !== "1")("transformers embedder (real model)", () => {
  it("produces normalized 384-dim vectors with sensible similarity", async () => {
    const e = createTransformersEmbedder();
    const [cart, coupon, weather] = await e.embed([
      "The cart total becomes negative after applying a coupon",
      "Discount code makes the order total below zero",
      "It will rain in Saigon tomorrow afternoon",
    ]);
    for (const v of [cart!, coupon!, weather!]) {
      expect(v.length).toBe(384);
      expect(Math.abs(Math.hypot(...v) - 1)).toBeLessThan(1e-3);
    }
    expect(dot(cart!, coupon!)).toBeGreaterThan(dot(cart!, weather!));
    console.error(`[smoke] sim(cart,coupon)=${dot(cart!, coupon!).toFixed(3)} sim(cart,weather)=${dot(cart!, weather!).toFixed(3)}`);
  }, 600_000);
});
