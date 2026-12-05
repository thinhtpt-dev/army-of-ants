import { describe, expect, it, vi } from "vitest";
import { parseBugIssueBody, planIssueUpserts, renderBugIssueBody } from "../../src/github/bug-issue-body.js";
import { toCliJsonSchema } from "../../src/llm/claude-runner.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvidenceContext } from "../../src/predict-evidence-classifier.js";
import { applyHiddennessPolicy } from "../../src/predict-hiddenness-policy.js";
import { ConfigSchema, MAX_WHY_HIDDEN_CHARS, ModelPredictionSchema, PredictedBugSchema } from "../../src/types.js";
import { sampleBug } from "../github/sample-bug-fixture.js";
import { writeFiles } from "../kb/kb-test-helpers.js";

const kbDir = mkdtempSync(join(tmpdir(), "aoa-hidden-kb-"));
writeFiles(kbDir, { "shop/services/orders/create.ts": "x", "shop-web/src/cart.ts": "x", "specs/api.md": "x" });
const ctx: EvidenceContext = {
  changedFiles: ["services/orders/create.ts", "package.json"],
  prRepo: "acme/shop",
  sources: [
    { type: "git", name: "shop", url: "https://github.com/acme/shop.git" },
    { type: "git", name: "shop-web", url: "https://github.com/acme/shop-web.git" },
    { type: "local", name: "specs", path: "/unused" },
  ],
  kbDir,
};

describe("applyHiddennessPolicy", () => {
  const hidden = (title: string, evidence: string[]) => sampleBug({ title, hiddenness: "needs-context", whyHidden: "consumer is elsewhere", evidence });
  const obvious = (title: string) => sampleBug({ title, hiddenness: "diff-visible", whyHidden: "visible in the diff" });

  it("orders needs-context first and caps diff-visible bugs, logging the drops", () => {
    const warn = vi.fn();
    const out = applyHiddennessPolicy(
      [obvious("Obvious one here"), hidden("Hidden one here", ["services/orders/create.ts:3", "shop-web/src/cart.ts:88"]), obvious("Obvious two here"), obvious("Obvious three here")],
      ctx, 2, warn,
    );
    expect(out.map((b) => b.title)).toEqual(["Hidden one here", "Obvious one here", "Obvious two here"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dropping diff-visible bug "Obvious three here": predict.maxObvious is 2/));
  });

  it("downgrades needs-context bugs that cite only changed files", () => {
    const warn = vi.fn();
    const out = applyHiddennessPolicy([hidden("Claims hidden only", ["services/orders/create.ts:42", "`./services/orders/create.ts:50`", "shop/services/orders/create.ts:1", "the diff"])], ctx, 0, warn);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/claims needs-context but cites nothing that resolves outside the changed files/));
    const kept = applyHiddennessPolicy([hidden("Claims hidden only", ["services/orders/create.ts:42"])], ctx, 1, () => undefined);
    expect(kept[0]!.hiddenness).toBe("diff-visible");
  });

  it("treats unclassified bugs as diff-visible and keeps existingIssue links for re-predict dedupe", () => {
    const out = applyHiddennessPolicy([sampleBug({ existingIssue: 7 }), hidden("Hidden linked one", ["specs/api.md:4"])].map((b, i) => (i === 1 ? { ...b, existingIssue: 9 } : b)), ctx, 2, () => undefined);
    expect(out.map((b) => [b.hiddenness, b.existingIssue])).toEqual([["needs-context", 9], ["diff-visible", 7]]);
    const plans = planIssueUpserts(12, out, [{ number: 7, fp: "aaaaaaaaaaaa" }, { number: 9, fp: "bbbbbbbbbbbb" }], () => undefined);
    expect(plans.map((p) => p.existing)).toEqual([9, 7]);
  });
});

describe("hiddenness schema", () => {
  it("keeps the fields optional for issue bodies filed before they existed", () => {
    expect(PredictedBugSchema.safeParse(sampleBug()).success).toBe(true);
    const old = renderBugIssueBody({ owner: "acme", repo: "shop", number: 12 }, sampleBug());
    expect(parseBugIssueBody(old)?.bug?.hiddenness).toBeUndefined();
  });

  it("requires both fields in the model output schema and in the JSON schema sent to claude", () => {
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug()] }).success).toBe(false);
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug({ hiddenness: "needs-context", whyHidden: "x" })] }).success).toBe(true);
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug({ hiddenness: "needs-context", whyHidden: "" })] }).success).toBe(false);
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug({ hiddenness: "needs-context", whyHidden: "w".repeat(MAX_WHY_HIDDEN_CHARS + 1) })] }).success).toBe(false);
    const json = JSON.parse(toCliJsonSchema(ModelPredictionSchema)) as { properties: { bugs: { items: { required: string[]; properties: Record<string, { enum?: string[] }> } } } };
    const item = json.properties.bugs.items;
    expect(item.required).toEqual(expect.arrayContaining(["hiddenness", "whyHidden"]));
    expect(item.properties.hiddenness!.enum).toEqual(["diff-visible", "needs-context"]);
  });

  it("defaults predict.maxObvious to 2 and bounds it", () => {
    const base = { services: [{ name: "api", deployedUrl: "https://api.example.com" }] };
    expect(ConfigSchema.parse(base).predict.maxObvious).toBe(2);
    expect(ConfigSchema.parse({ ...base, predict: { maxBugs: 4 } }).predict.maxObvious).toBe(2);
    expect(ConfigSchema.parse({ ...base, predict: { maxObvious: 0 } }).predict.maxObvious).toBe(0);
    expect(ConfigSchema.safeParse({ ...base, predict: { maxObvious: 9 } }).success).toBe(false);
  });
});
