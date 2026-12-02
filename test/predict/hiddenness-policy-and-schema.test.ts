import { describe, expect, it, vi } from "vitest";
import { changedFileMatcher, evidencePath } from "../../src/changed-file-path-match.js";
import { parseBugIssueBody, planIssueUpserts, renderBugIssueBody } from "../../src/github/bug-issue-body.js";
import { toCliJsonSchema } from "../../src/llm/claude-runner.js";
import { applyHiddennessPolicy } from "../../src/predict-hiddenness-policy.js";
import { ConfigSchema, ModelPredictionSchema, PredictedBugSchema } from "../../src/types.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const changed = ["services/orders/create.ts", "package.json"];

describe("evidence paths vs changed files", () => {
  it("strips line suffixes, quotes and anchors", () => {
    expect(evidencePath("`services/orders/create.ts:42`")).toBe("services/orders/create.ts");
    expect(evidencePath("./a/b.ts:10-20")).toBe("a/b.ts");
    expect(evidencePath("a/b.md#L5-L9")).toBe("a/b.md");
    expect(evidencePath("a/b.ts (line 3)")).toBe("a/b.ts");
  });

  it("matches the same file under another root, but not a bare common name", () => {
    const inDiff = changedFileMatcher(changed);
    expect(inDiff("services/orders/create.ts")).toBe(true);
    expect(inDiff("shop/services/orders/create.ts")).toBe(true);
    expect(inDiff("orders/create.ts")).toBe(true);
    expect(inDiff("package.json")).toBe(true);
    expect(inDiff("payments/package.json")).toBe(false);
    expect(inDiff("web/src/api/orders-client.ts")).toBe(false);
  });
});

describe("applyHiddennessPolicy", () => {
  const hidden = (title: string, evidence: string[]) => sampleBug({ title, hiddenness: "needs-context", whyHidden: "consumer is elsewhere", evidence });
  const obvious = (title: string) => sampleBug({ title, hiddenness: "diff-visible", whyHidden: "visible in the diff" });

  it("orders needs-context first and caps diff-visible bugs, logging the drops", () => {
    const warn = vi.fn();
    const out = applyHiddennessPolicy(
      [obvious("Obvious one here"), hidden("Hidden one here", ["services/orders/create.ts:3", "shop-web/src/cart.ts:88"]), obvious("Obvious two here"), obvious("Obvious three here")],
      changed, 2, warn,
    );
    expect(out.map((b) => b.title)).toEqual(["Hidden one here", "Obvious one here", "Obvious two here"]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dropping diff-visible bug "Obvious three here": predict.maxObvious is 2/));
  });

  it("downgrades needs-context bugs that cite only changed files", () => {
    const warn = vi.fn();
    const out = applyHiddennessPolicy([hidden("Claims hidden only", ["services/orders/create.ts:42", "`./services/orders/create.ts:50`"])], changed, 0, warn);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/claims needs-context but cites only changed files/));
    const kept = applyHiddennessPolicy([hidden("Claims hidden only", ["services/orders/create.ts:42"])], changed, 1, () => undefined);
    expect(kept[0]!.hiddenness).toBe("diff-visible");
  });

  it("treats unclassified bugs as diff-visible and keeps existingIssue links for re-predict dedupe", () => {
    const out = applyHiddennessPolicy([sampleBug({ existingIssue: 7 }), hidden("Hidden linked one", ["docs/api.md:4"])].map((b, i) => (i === 1 ? { ...b, existingIssue: 9 } : b)), changed, 2, () => undefined);
    expect(out.map((b) => [b.hiddenness, b.existingIssue])).toEqual([["needs-context", 9], ["diff-visible", 7]]);
    const plans = planIssueUpserts(12, out, [{ number: 7, fp: "aaaaaaaaaaaa" }, { number: 9, fp: "bbbbbbbbbbbb" }], () => undefined);
    expect(plans.map((p) => p.existing)).toEqual([9, 7]);
  });
});

describe("hiddenness schema", () => {
  it("keeps the fields optional for issue bodies filed before they existed", () => {
    expect(PredictedBugSchema.safeParse(sampleBug()).success).toBe(true);
    const old = renderBugIssueBody(12, sampleBug());
    expect(parseBugIssueBody(old)?.bug?.hiddenness).toBeUndefined();
  });

  it("requires both fields in the model output schema and in the JSON schema sent to claude", () => {
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug()] }).success).toBe(false);
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug({ hiddenness: "needs-context", whyHidden: "x" })] }).success).toBe(true);
    expect(ModelPredictionSchema.safeParse({ bugs: [sampleBug({ hiddenness: "needs-context", whyHidden: "" })] }).success).toBe(false);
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
