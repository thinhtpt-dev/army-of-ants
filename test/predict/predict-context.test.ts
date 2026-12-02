import { describe, expect, it } from "vitest";
import { mapFilesToServices } from "../../src/github/pr-service-mapping.js";
import { truncateDiff } from "../../src/github/pull-requests.js";
import { buildKbQueries, extractChangedIdentifiers, gatherKbHits, mergeKbHits } from "../../src/llm/predict-kb-context.js";
import { sanitizeBugs } from "../../src/predict.js";
import type { KbHit, Service } from "../../src/types.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const svc = (name: string, over: Partial<Service> = {}): Service => ({ name, deployedUrl: `https://${name}.example.com`, integratesWith: [], ...over });
const services: Service[] = [
  svc("web", { repo: "acme/shop", path: "apps/web", integratesWith: ["orders"] }),
  svc("orders", { repo: "acme/shop", path: "services/orders", integratesWith: ["payments"] }),
  svc("payments", { repo: "acme/payments" }),
  svc("notifier", { repo: "acme/notifier", integratesWith: ["orders"] }),
];

describe("mapFilesToServices", () => {
  it("maps by repo + path prefix and expands integration both ways", () => {
    const m = mapFilesToServices(services, "ACME/shop", ["services/orders/create.ts", "./services/orders/db.ts"]);
    expect(m.touched.map((s) => s.name)).toEqual(["orders"]);
    expect(m.integration.map((s) => s.name).sort()).toEqual(["notifier", "payments", "web"]);
    expect(m.fallback).toBe(false);
  });

  it("does not match a sibling directory sharing a prefix", () => {
    const m = mapFilesToServices(services, "acme/shop", ["apps/webhooks/x.ts", "apps/web/page.tsx"]);
    expect(m.touched.map((s) => s.name)).toEqual(["web"]);
  });

  it("treats a service without path as owning the whole repo", () => {
    expect(mapFilesToServices(services, "acme/payments", ["README.md"]).touched.map((s) => s.name)).toEqual(["payments"]);
  });

  it("falls back to repo services, then all services", () => {
    const repoFallback = mapFilesToServices(services, "acme/shop", ["package.json"]);
    expect(repoFallback).toMatchObject({ fallback: true });
    expect(repoFallback.touched.map((s) => s.name)).toEqual(["web", "orders"]);
    expect(mapFilesToServices(services, "other/repo", ["x"]).touched).toHaveLength(4);
  });
});

describe("KB query building", () => {
  const diff = [
    "diff --git a/src/orders.ts b/src/orders.ts",
    "--- a/src/orders.ts",
    "+++ b/src/orders.ts",
    "@@ -10,6 +10,8 @@ export async function createOrder(req) {",
    "+  router.post('/api/orders/bulk', bulkCreate);",
    "+const validateQty = (q) => q >= 0;",
    "-class OrderService {",
    " unchanged function ignored() {}",
  ].join("\n");

  it("extracts identifiers and routes from changed lines and hunk headers only", () => {
    const ids = extractChangedIdentifiers(diff);
    expect(ids).toEqual(expect.arrayContaining(["createOrder", "/api/orders/bulk", "validateQty", "OrderService"]));
    expect(ids).not.toContain("ignored");
  });

  it("builds bounded, deduped queries", () => {
    const q = buildKbQueries({ title: "Bulk orders", body: "<!-- tmpl -->Adds bulk", files: ["a.ts", "b.ts"], identifiers: ["x", "y"] });
    expect(q[0]).toBe("Bulk orders. Adds bulk");
    expect(q).toContain("a.ts b.ts");
    expect(buildKbQueries({ title: "t", body: "", files: Array.from({ length: 200 }, (_, i) => `f${i}`), identifiers: [] }).length).toBeLessThanOrEqual(12);
  });

  const hit = (file: string, score: number): KbHit => ({ source: "s", file, startLine: 1, endLine: 5, text: "t", score });

  it("dedupes hits keeping the best score", () => {
    expect(mergeKbHits([hit("a", 0.2), hit("b", 0.9), hit("a", 0.5)], 10).map((h) => [h.file, h.score])).toEqual([["b", 0.9], ["a", 0.5]]);
  });

  it("degrades to no hits when search fails", async () => {
    const warnings: string[] = [];
    const hits = await gatherKbHits(["q1", "q2"], 3, async () => { throw new Error("no db"); }, (m) => warnings.push(m));
    expect(hits).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});

describe("prediction post-processing", () => {
  it("canonicalises service names, drops unknown services and caps the count", () => {
    const out = sanitizeBugs(
      [sampleBug({ service: "ORDERS" }), sampleBug({ service: "ghost" }), sampleBug({ title: "Third bug here" })],
      services, 1, () => undefined,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.service).toBe("orders");
  });

  it("truncates huge diffs with a note", () => {
    const big = "line\n".repeat(1000);
    const t = truncateDiff(big, 100);
    expect(t.truncated).toBe(true);
    expect(t.diff).toContain("diff truncated by army-of-ants");
    expect(truncateDiff("small").truncated).toBe(false);
  });
});
