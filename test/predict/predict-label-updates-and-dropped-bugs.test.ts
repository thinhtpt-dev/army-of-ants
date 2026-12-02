import { describe, expect, it, vi } from "vitest";
import { planIssueUpserts } from "../../src/github/bug-issue-body.js";
import { updateIssue } from "../../src/github/bug-issues.js";
import { runGh } from "../../src/github/gh-cli.js";
import { staleTypeLabels } from "../../src/predict.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

vi.mock("../../src/github/gh-cli.js", async (orig) => ({ ...(await orig<object>()), runGh: vi.fn(async () => "") }));

describe("re-predict type label changes", () => {
  it("finds type labels that differ from the new type", () => {
    expect(staleTypeLabels(["bug-first", "predicted", "type:gap", "type:edge-case"], "edge-case")).toEqual(["type:gap"]);
    expect(staleTypeLabels(["bug-first", "type:edge-case"], "edge-case")).toEqual([]);
  });

  it("keeps type:* labels that are not aoa bug types", () => {
    expect(staleTypeLabels(["type:regression", "type:docs", "type:ui-ux"], "gap")).toEqual(["type:ui-ux"]);
    expect(staleTypeLabels(["Type:Gap", "TYPE:UI-UX"], "ui-ux")).toEqual(["Type:Gap"]);
  });

  it("removes stale labels in the same gh issue edit call", async () => {
    await updateIssue({ owner: "acme", repo: "shop", number: 12 }, 5, "title", "body", ["bug-first", "type:edge-case"], ["type:gap"]);
    expect(vi.mocked(runGh).mock.calls[0]![0]).toEqual([
      "issue", "edit", "5", "-R", "acme/shop", "--title", "title", "--body-file", "-",
      "--add-label", "bug-first,type:edge-case", "--remove-label", "type:gap",
    ]);
  });
});

describe("planIssueUpserts", () => {
  it("warns when a second bug is linked to an issue already used in this prediction", () => {
    const warn = vi.fn();
    const plans = planIssueUpserts(12, [
      sampleBug({ title: "First bug linked to five", existingIssue: 5 }),
      sampleBug({ title: "Second bug linked to five", existingIssue: 5 }),
    ], [{ number: 5, fp: "aaaaaaaaaaaa" }], warn);
    expect(plans.map((p) => [p.bug.title, p.existing])).toEqual([["First bug linked to five", 5]]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dropping bug "Second bug linked to five": issue #5 is already used/));
  });
});
