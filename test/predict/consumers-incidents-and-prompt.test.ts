import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mapFilesToServices } from "../../src/github/pr-service-mapping.js";
import { contractTermsFromDiff, extractChangedFieldNames, routeStaticPrefix } from "../../src/llm/predict-changed-contract-terms.js";
import { MAX_CONSUMER_CHARS, MAX_CONSUMER_SNIPPETS, scanConsumers } from "../../src/llm/predict-consumer-scan.js";
import { extractChangedIdentifiers, gatherPastIncidents, issueSourceNames } from "../../src/llm/predict-kb-context.js";
import { buildPredictPrompt } from "../../src/llm/predict-prompt.js";
import type { KbHit, KbSource, Service } from "../../src/types.js";
import { writeFiles } from "../kb/kb-test-helpers.js";

const diff = [
  "diff --git a/services/orders/create.ts b/services/orders/create.ts",
  "--- a/services/orders/create.ts",
  "+++ b/services/orders/create.ts",
  "@@ -1,6 +1,8 @@",
  "-  return res.json({ orderId: o.id, totalCents: o.total, status: o.status });",
  "+  return res.json({ orderId: o.id, amountCents: o.total, status: o.status });",
  "+  @Post('orders/:id/refund')",
  "+  router.get('/api/orders/:orderId/items', listItems);",
  "+  case 'pending': break;",
].join("\n");

describe("changed contract terms", () => {
  it("finds fields present on one side only, skipping generic and unchanged keys", () => {
    const fields = extractChangedFieldNames(diff);
    expect(fields.sort()).toEqual(["amountCents", "totalCents"]);
  });

  it("extracts decorator and route-table routes and their static prefix", () => {
    expect(extractChangedIdentifiers(diff)).toEqual(expect.arrayContaining(["orders/:id/refund", "/api/orders/:orderId/items"]));
    expect(extractChangedIdentifiers('+  { path: "/api/coupons", handler }')).toContain("/api/coupons");
    expect(routeStaticPrefix("/api/orders/:orderId/items")).toBe("/api/orders");
    expect(routeStaticPrefix("/api/v2/carts/{id}")).toBe("/api/v2/carts");
    const terms = contractTermsFromDiff(diff);
    expect(terms).toEqual(expect.arrayContaining([{ term: "/api/orders", kind: "route" }, { term: "totalCents", kind: "word" }]));
    expect(terms.map((t) => t.term)).not.toContain("orders");
    expect(contractTermsFromDiff("+  @Get('carts/:id/lines')")).toEqual([]);
    expect(contractTermsFromDiff("+  @Get('carts/lines')")).toEqual([{ term: "carts/lines", kind: "route" }]);
  });
});

describe("scanConsumers", () => {
  const sources: KbSource[] = [
    { type: "git", name: "shop", url: "https://github.com/acme/shop.git" },
    { type: "local", name: "specs", path: "/unused" },
    { type: "issues", name: "past-bugs", repo: "acme/shop", labels: ["bug"], limit: 10 },
  ];

  function kb(): string {
    const kbDir = mkdtempSync(join(tmpdir(), "aoa-consumers-"));
    writeFiles(kbDir, {
      "shop/services/orders/create.ts": "res.json({ totalCents })\n", // the changed file itself: skipped
      "shop/web/src/cart.ts": ["a", "b", "c", "d", "e", "const t = order.totalCents / 100;", "f", "g", "h", "i", "j"].join("\n"),
      "shop/web/src/api.ts": "fetch(`/api/orders/${id}/items`)\nconst subtotalCents = 1;\n",
      "specs/orders.md": "GET /api/orders/{orderId}/items returns totalCents\n",
      "past-bugs/issue-1.md": "totalCents was wrong once\n",
    });
    return kbDir;
  }

  it("returns ±4-line snippets from files outside the PR, labelled with matched terms", () => {
    const out = scanConsumers({ kbDir: kb(), sources, prRepo: "acme/shop", changedFiles: ["services/orders/create.ts"], terms: contractTermsFromDiff(diff) });
    const files = out.map((s) => s.file);
    expect(files).toEqual(expect.arrayContaining(["shop/web/src/cart.ts", "shop/web/src/api.ts", "specs/orders.md"]));
    expect(files).not.toContain("shop/services/orders/create.ts");
    expect(files.some((f) => f.startsWith("past-bugs/"))).toBe(false);
    const cart = out.find((s) => s.file === "shop/web/src/cart.ts")!;
    expect([cart.startLine, cart.endLine]).toEqual([2, 10]);
    expect(cart.text).toContain("6| const t = order.totalCents / 100;");
    expect(cart.terms).toContain("totalCents");
  });

  it("keeps files in another repo's source that share a path with a changed file", () => {
    const kbDir = mkdtempSync(join(tmpdir(), "aoa-consumers-"));
    writeFiles(kbDir, {
      "backend/src/api/orders.ts": "export function getOrderTotals() { return { totalCents }; }\n",
      "web/src/api/orders.ts": "const t = await getOrderTotals();\nshow(t.totalCents);\n",
      "docs/src/api/orders.ts": "getOrderTotals example\n",
      "partner/src/api/orders.ts": "client.getOrderTotals()\n",
    });
    const out = scanConsumers({
      kbDir,
      sources: [
        { type: "git", name: "backend", url: "https://github.com/acme/backend.git" },
        { type: "git", name: "web", url: "https://github.com/acme/web.git" },
        { type: "local", name: "docs", path: "/unused" },
        { type: "local", name: "partner", path: "/unused", repo: "acme/partner" },
      ],
      prRepo: "acme/backend",
      changedFiles: ["src/api/orders.ts"],
      terms: [{ term: "getOrderTotals", kind: "word" }, { term: "totalCents", kind: "word" }],
    });
    // docs is a local source without repo: it may be the PR's repo, so its same-path file is skipped.
    expect(out.map((s) => s.file).sort()).toEqual(["partner/src/api/orders.ts", "web/src/api/orders.ts"]);
  });

  it("skips the changed file in a local source that opts in with repo", () => {
    const kbDir = mkdtempSync(join(tmpdir(), "aoa-consumers-"));
    writeFiles(kbDir, { "checkout/src/api/orders.ts": "getOrderTotals\n", "checkout/src/ui/cart.ts": "getOrderTotals\n" });
    const out = scanConsumers({
      kbDir, sources: [{ type: "local", name: "checkout", path: "/unused", repo: "acme/backend" }], prRepo: "acme/backend",
      changedFiles: ["src/api/orders.ts"], terms: [{ term: "getOrderTotals", kind: "word" }],
    });
    expect(out.map((s) => s.file)).toEqual(["checkout/src/ui/cart.ts"]);
  });

  it("fails closed for a local source without repo: a checkout or a docs sub-folder of the PR repo", () => {
    const kbDir = mkdtempSync(join(tmpdir(), "aoa-consumers-"));
    writeFiles(kbDir, {
      "shop/src/api/orders.ts": "getOrderTotals (pre-change copy)\n",
      "shop/src/ui/cart.ts": "getOrderTotals()\n",
      "contracts/api-contract.md": "getOrderTotals returns totalCents\n",
      "web/src/checkout.ts": "getOrderTotals()\n",
    });
    const out = scanConsumers({
      kbDir,
      sources: [
        { type: "local", name: "shop", path: "/unused" },
        { type: "local", name: "contracts", path: "/unused" },
        { type: "git", name: "web", url: "https://github.com/acme/web.git" },
      ],
      prRepo: "acme/shop",
      changedFiles: ["src/api/orders.ts", "docs/api-contract.md"],
      terms: [{ term: "getOrderTotals", kind: "word" }],
    });
    expect(out.map((s) => s.file).sort()).toEqual(["shop/src/ui/cart.ts", "web/src/checkout.ts"]);
  });

  it("matches identifiers on word boundaries only", () => {
    const out = scanConsumers({ kbDir: kb(), sources, prRepo: "acme/shop", changedFiles: [], terms: [{ term: "totalCents", kind: "word" }] });
    expect(out.map((s) => s.file)).not.toContain("shop/web/src/api.ts"); // only subtotalCents there
  });

  it("caps snippet count and total size", () => {
    const kbDir = mkdtempSync(join(tmpdir(), "aoa-consumers-"));
    writeFiles(kbDir, Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`specs/f${n}.md`, `${"x".repeat(250)}\nuses totalCents\n${"y".repeat(250)}\n`])));
    const out = scanConsumers({ kbDir, sources, prRepo: "acme/shop", changedFiles: [], terms: [{ term: "totalCents", kind: "word" }] });
    expect(out.length).toBeLessThanOrEqual(MAX_CONSUMER_SNIPPETS);
    expect(out.reduce((n, s) => n + s.text.length, 0)).toBeLessThanOrEqual(MAX_CONSUMER_CHARS);
    expect(scanConsumers({ kbDir: join(kbDir, "missing"), sources, prRepo: "acme/shop", changedFiles: [], terms: [{ term: "x", kind: "word" }] })).toEqual([]);
  });
});

describe("past incidents", () => {
  const hit = (source: string, file: string, score: number): KbHit => ({ source, file, startLine: 1, endLine: 3, text: "t", score });

  it("merges issue-source general hits with filtered dedicated searches", async () => {
    const sources = issueSourceNames([{ type: "issues", name: "bugs", repo: "a/b", labels: ["bug"], limit: 5 }, { type: "local", name: "docs", path: "/x" }]);
    const ks: number[] = [];
    const out = await gatherPastIncidents(["q1", "q2"], [hit("bugs", "bugs/1.md", 0.5), hit("docs", "docs/a.md", 0.9)], sources, 3, async (_q, k) => {
      ks.push(k);
      return [hit("docs", "docs/b.md", 0.8), hit("bugs", "bugs/2.md", 0.4), hit("bugs", "bugs/1.md", 0.6)];
    }, () => undefined);
    expect(ks).toEqual([12, 12]);
    expect(out.map((h) => [h.file, h.score])).toEqual([["bugs/1.md", 0.6], ["bugs/2.md", 0.4]]);
    expect(await gatherPastIncidents(["q"], [], new Set(), 3, async () => { throw new Error("unused"); }, () => undefined)).toEqual([]);
  });

  it("degrades to general hits when search fails", async () => {
    const warnings: string[] = [];
    const out = await gatherPastIncidents(["q"], [hit("bugs", "bugs/1.md", 0.5)], new Set(["bugs"]), 3, async () => { throw new Error("no db"); }, (m) => warnings.push(m));
    expect(out).toHaveLength(1);
    expect(warnings[0]).toMatch(/past-incident search unavailable/);
  });
});

describe("integration context reverse edges", () => {
  it("includes services that list a touched service in their own integratesWith", () => {
    const svcs: Service[] = [
      { name: "orders", repo: "acme/shop", path: "services/orders", deployedUrl: "https://o.example.com", integratesWith: [] },
      { name: "billing", repo: "acme/billing", deployedUrl: "https://b.example.com", integratesWith: ["orders"] },
      { name: "search", repo: "acme/search", deployedUrl: "https://s.example.com", integratesWith: ["catalog"] },
    ];
    const m = mapFilesToServices(svcs, "acme/shop", ["services/orders/create.ts"]);
    expect(m.integration.map((s) => s.name)).toEqual(["billing"]);
  });
});

describe("predict prompt", () => {
  const svc: Service = { name: "orders", deployedUrl: "https://o.example.com", integratesWith: [] };
  const prompt = buildPredictPrompt({
    prSlug: "acme/shop#1", title: "t", body: "", baseRef: "main", headRef: "f", files: ["services/orders/create.ts"], diff,
    mapping: { touched: [svc], integration: [], fallback: false }, hits: [],
    consumers: [{ file: "shop/web/src/cart.ts", startLine: 2, endLine: 10, terms: ["totalCents"], text: "6| order.totalCents" }],
    incidents: [{ source: "bugs", file: "bugs/issue-7.md", startLine: 1, endLine: 4, text: "double refund on retry", score: 0.5 }],
    existing: [], maxBugs: 5, kbDir: "/kb",
  });

  it("frames the task around bugs a diff-only review misses", () => {
    expect(prompt).toContain("A code-review agent has already reviewed this diff");
    for (const cls of ["Contract drift", "Concurrency and interleaving", "Caching, staleness", "Retries and idempotency", "seed data, config or docs", "Repeats of past incidents", "Cross-service timing"]) expect(prompt).toContain(cls);
    expect(prompt).toMatch(/Set `hiddenness` on every bug/);
    expect(prompt).toMatch(/Set `whyHidden` on every bug/);
    expect(prompt).toContain("PARALLEL xN <METHOD> <body>");
    expect(prompt).toContain("precision matters more than recall");
  });

  it("renders KB hit headers KB-rooted so cited paths resolve", () => {
    const p = buildPredictPrompt({
      prSlug: "acme/shop#1", title: "t", body: "", baseRef: "main", headRef: "f", files: [], diff: "",
      mapping: { touched: [svc], integration: [], fallback: false },
      hits: [{ source: "web", file: "web/src/api/orders.ts", startLine: 2, endLine: 9, text: "x", score: 0.5 }],
      consumers: [], incidents: [], existing: [], maxBugs: 5, kbDir: "/kb",
    });
    expect(p).toContain("#### web/src/api/orders.ts:2-9 (score 0.500)");
    expect(p).not.toContain("web/web/");
  });

  it("includes the consumers and past incidents sections", () => {
    expect(prompt).toContain("## Consumers of changed code outside this PR");
    expect(prompt).toContain("#### shop/web/src/cart.ts:2-10 (mentions `totalCents`)");
    expect(prompt).toContain("## Past incidents");
    expect(prompt).toContain("double refund on retry");
  });
});
