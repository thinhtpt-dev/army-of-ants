import { describe, expect, it } from "vitest";
import type { BugIssue } from "../../src/github/bug-issues.js";
import {
  PR_SUMMARY_MARKER,
  renderPrSummary,
  statusFromLabels,
  summaryEntriesFromIssues,
} from "../../src/github/pr-summary-comment.js";
import { sampleBug } from "./sample-bug-fixture.js";

const bugA = sampleBug();
const bugB = sampleBug({ title: "Order list N+1 query", type: "performance", severity: "medium" });
const bugC = sampleBug({ title: "Cart button overlaps footer", type: "ui-ux", service: "web", severity: "low" });

describe("renderPrSummary", () => {
  it("renders the predicted state as an unchecked checklist", () => {
    const out = renderPrSummary([
      { issue: 101, bug: bugA, status: "predicted" },
      { issue: 102, bug: bugB, status: "predicted" },
    ]);
    expect(out.startsWith(PR_SUMMARY_MARKER)).toBe(true);
    expect(out).toContain("🐜 army-of-ants — 2 predicted bugs");
    expect(out).toContain("- [ ] #101 edge-case orders Checkout accepts zero quantity (high)");
    expect(out).toContain("- [ ] #102 performance orders Order list N+1 query (medium)");
  });

  it("renders verdicts: confirmed, struck-through not reproduced, needs-human", () => {
    const out = renderPrSummary([
      { issue: 101, bug: bugA, status: "reproduced" },
      { issue: 102, bug: bugB, status: "not-reproduced" },
      { issue: 103, bug: bugC, status: "inconclusive" },
    ]);
    expect(out).toContain("- [x] #101 edge-case orders Checkout accepts zero quantity (high) — **confirmed**");
    expect(out).toContain("- [ ] ~~#102 performance orders Order list N+1 query (medium)~~ — not reproduced (closed)");
    expect(out).toContain("- [?] #103 ui-ux web Cart button overlaps footer (low) — needs-human");
    expect(out).toContain("Verified 3/3");
  });

  it("uses singular wording and an empty note", () => {
    expect(renderPrSummary([{ issue: 1, bug: bugA, status: "predicted" }])).toContain("— 1 predicted bug\n");
    expect(renderPrSummary([])).toContain("No concrete bugs predicted");
  });
});

describe("status derivation", () => {
  it("maps labels to status with verdicts winning", () => {
    expect(statusFromLabels(["bug-first", "predicted"])).toBe("predicted");
    expect(statusFromLabels(["bug-confirmed", "predicted"])).toBe("reproduced");
    expect(statusFromLabels(["bug-not-reproduced"])).toBe("not-reproduced");
    expect(statusFromLabels(["needs-human"])).toBe("inconclusive");
  });

  it("skips issues whose bug JSON is unreadable", () => {
    const base = { pr: 12, fp: "abcdefabcdef", title: "t", url: "u", state: "OPEN" };
    const issues: BugIssue[] = [
      { ...base, number: 1, bug: bugA, labels: ["predicted"] },
      { ...base, number: 2, bug: null, labels: ["predicted"] },
    ];
    expect(summaryEntriesFromIssues(issues)).toEqual([{ issue: 1, bug: bugA, status: "predicted" }]);
  });
});
