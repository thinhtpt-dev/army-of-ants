import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { syncKbWithEmbedder } from "../../src/kb/kb-sync.js";
import { searchKbWithEmbedder, toFtsQuery, reciprocalRankFusion } from "../../src/kb/kb-search.js";
import { createFakeEmbedder } from "./fake-embedder.js";
import { makeTempConfig, numberedLines, writeFiles } from "./kb-test-helpers.js";
import { renderKbHits } from "../../src/llm/predict-prompt-sections.js";

let srcDir: string;
beforeEach(() => {
  srcDir = mkdtempSync(join(tmpdir(), "aoa-src-"));
  writeFiles(srcDir, {
    "docs/checkout.md": "# Checkout\nThe cart total must never go negative when a coupon is applied.\n",
    "docs/auth.md": "# Auth\nSessions expire after 30 minutes of inactivity.\n",
    "src/orders.ts": numberedLines(130, "// orders handler"),
    "node_modules/pkg/index.js": "ignored",
  });
});

describe("syncKb incremental indexing", () => {
  it("indexes once, then is a no-op, then re-indexes only changed files and drops deleted ones", async () => {
    const cfg = makeTempConfig([{ type: "local", name: "docs", path: srcDir }]);
    const embedder = createFakeEmbedder();

    const first = await syncKbWithEmbedder(cfg, embedder);
    expect(first.sources).toEqual([{ name: "docs", files: 3, indexed: 3, removed: 0, skipped: 0 }]);
    expect(existsSync(join(cfg.kbDir, "docs/src/orders.ts"))).toBe(true);
    expect(existsSync(join(cfg.kbDir, "docs/node_modules"))).toBe(false);

    const callsBefore = embedder.calls.length;
    const second = await syncKbWithEmbedder(cfg, embedder);
    expect(second.sources[0]).toMatchObject({ files: 3, indexed: 0, removed: 0 });
    expect(embedder.calls.length).toBe(callsBefore);

    writeFileSync(join(srcDir, "docs/auth.md"), "# Auth\nSessions now expire after 5 minutes.\n");
    const third = await syncKbWithEmbedder(cfg, embedder);
    expect(third.sources[0]).toMatchObject({ indexed: 1, removed: 0 });
    expect(embedder.calls.at(-1)!.every((t) => t.startsWith("docs/docs/auth.md"))).toBe(true);

    rmSync(join(srcDir, "docs/checkout.md"));
    const fourth = await syncKbWithEmbedder(cfg, embedder);
    expect(fourth.sources[0]).toMatchObject({ files: 2, indexed: 0, removed: 1 });
    expect(existsSync(join(cfg.kbDir, "docs/docs/checkout.md"))).toBe(false);
    const hits = await searchKbWithEmbedder(cfg, "coupon negative cart", 5, embedder);
    expect(hits.some((h) => h.file === "docs/docs/checkout.md")).toBe(false);
  });

  it("drops sources removed from config and rejects unsafe source names", async () => {
    const embedder = createFakeEmbedder();
    const root = mkdtempSync(join(tmpdir(), "aoa-kb-"));
    await syncKbWithEmbedder(makeTempConfig([{ type: "local", name: "docs", path: srcDir }], root), embedder);
    const cfg = makeTempConfig([], root);
    await syncKbWithEmbedder(cfg, embedder);
    expect(await searchKbWithEmbedder(cfg, "coupon", 5, embedder)).toEqual([]);
    await expect(syncKbWithEmbedder(makeTempConfig([{ type: "local", name: "../x", path: srcDir }]), embedder)).rejects.toThrow(/must match/);
  });

  it("reports failing sources after syncing healthy ones", async () => {
    const cfg = makeTempConfig([
      { type: "local", name: "missing", path: join(srcDir, "nope") },
      { type: "local", name: "docs", path: srcDir },
    ]);
    const embedder = createFakeEmbedder();
    await expect(syncKbWithEmbedder(cfg, embedder)).rejects.toThrow(/missing: local source/);
    expect((await searchKbWithEmbedder(cfg, "coupon", 3, embedder))[0]?.file).toBe("docs/docs/checkout.md");
  });
});

describe("searchKb", () => {
  it("returns [] when the DB does not exist", async () => {
    const cfg = makeTempConfig([]);
    expect(await searchKbWithEmbedder(cfg, "anything", 5, createFakeEmbedder())).toEqual([]);
  });

  it("finds the expected file for a keyword query with line ranges", async () => {
    const cfg = makeTempConfig([{ type: "local", name: "docs", path: srcDir }]);
    const embedder = createFakeEmbedder();
    await syncKbWithEmbedder(cfg, embedder);
    const hits = await searchKbWithEmbedder(cfg, 'coupon "negative" total', 3, embedder);
    expect(hits[0]).toMatchObject({ source: "docs", file: "docs/docs/checkout.md", startLine: 1, endLine: 2 });
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(3);
    // The prompt header shows the path exactly as search returns it, so a copied citation resolves.
    const rendered = renderKbHits(hits.slice(0, 1), "");
    expect(rendered).toMatch(/^#### docs\/docs\/checkout\.md:1-2 /);
    expect(existsSync(join(cfg.kbDir, hits[0]!.file))).toBe(true);

    const orders = await searchKbWithEmbedder(cfg, "orders handler", 10, embedder);
    expect(orders.filter((h) => h.file === "docs/src/orders.ts").map((h) => [h.startLine, h.endLine]))
      .toEqual(expect.arrayContaining([[1, 60], [51, 110], [101, 130]]));
  });

  it("sanitizes FTS syntax and fuses ranks", () => {
    expect(toFtsQuery('foo "bar" OR baz* -(x)')).toBe('"foo" OR "bar" OR "or" OR "baz" OR "x"');
    expect(toFtsQuery('"" ***')).toBe("");
    expect(reciprocalRankFusion([[1, 2], [2, 3]]).map((r) => r.id)).toEqual([2, 1, 3]);
  });
});
