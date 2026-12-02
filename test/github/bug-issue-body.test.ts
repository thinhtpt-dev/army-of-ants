import { describe, expect, it } from "vitest";
import {
  bugFingerprint,
  bugMarker,
  normalizeTitle,
  parseBugIssueBody,
  planIssueUpserts,
  renderBugIssueBody,
} from "../../src/github/bug-issue-body.js";
import { sampleBug } from "./sample-bug-fixture.js";

const ref = { owner: "acme", repo: "shop", number: 12 };

describe("fingerprint", () => {
  it("is stable, 12 hex chars, and ignores cosmetic title changes", () => {
    const a = bugFingerprint(12, sampleBug());
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(bugFingerprint(12, sampleBug())).toBe(a);
    expect(bugFingerprint(12, sampleBug({ title: "  checkout ACCEPTS zero-quantity! " }))).toBe(a);
    expect(bugFingerprint(12, sampleBug({ service: "Orders" }))).toBe(a);
  });

  it("changes with PR, service, type or wording", () => {
    const a = bugFingerprint(12, sampleBug());
    expect(bugFingerprint(13, sampleBug())).not.toBe(a);
    expect(bugFingerprint(12, sampleBug({ service: "web" }))).not.toBe(a);
    expect(bugFingerprint(12, sampleBug({ type: "gap" }))).not.toBe(a);
    expect(bugFingerprint(12, sampleBug({ title: "Checkout accepts negative quantity" }))).not.toBe(a);
  });

  it("normalizes titles", () => {
    expect(normalizeTitle("  Foo--Bar: Ünïcode  42! ")).toBe("foo bar ünïcode 42");
  });
});

describe("planIssueUpserts", () => {
  it("updates matching issues, creates new ones, and drops in-run duplicates", () => {
    const a = sampleBug();
    const b = sampleBug({ title: "Order list N+1 query", type: "performance" });
    const dupOfA = sampleBug({ title: "checkout accepts ZERO quantity", severity: "low" });
    const plans = planIssueUpserts(12, [a, b, dupOfA], [{ number: 101, fp: bugFingerprint(12, a) }]);
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({ bug: a, existing: 101 });
    expect(plans[1]).toMatchObject({ bug: b, existing: undefined, fp: bugFingerprint(12, b) });
  });

  it("links a reworded bug to the issue the model names, ignores unknown numbers and strips the link", () => {
    const reworded = sampleBug({ title: "Zero quantity orders are accepted", existingIssue: 101 });
    const bogus = sampleBug({ title: "Totally new bug", type: "gap", existingIssue: 999 });
    const sameIssueAgain = sampleBug({ title: "Qty 0 accepted again", type: "gap", existingIssue: 101 });
    const plans = planIssueUpserts(12, [reworded, bogus, sameIssueAgain], [{ number: 101, fp: "unrelated-fp" }]);
    expect(plans.map((p) => p.existing)).toEqual([101, undefined]);
    expect(plans[0].bug).not.toHaveProperty("existingIssue");
  });
});

describe("issue body", () => {
  it("round-trips marker and bug JSON, even with backticks in text", () => {
    const bug = sampleBug();
    const body = renderBugIssueBody(ref, bug);
    expect(body).toContain(bugMarker("acme/shop", 12, bugFingerprint(12, bug)));
    expect(body.split("```json").length).toBe(2);
    expect(parseBugIssueBody(body)).toEqual({ repo: "acme/shop", pr: 12, fp: bugFingerprint(12, bug), bug });
  });

  it("shows why a diff-only review misses the bug, only when whyHidden is set", () => {
    const bug = sampleBug({ hiddenness: "needs-context", whyHidden: "The web client still sends `quantity`." });
    const body = renderBugIssueBody(ref, bug);
    expect(body).toContain("### Why a diff-only review misses this\nThe web client still sends `quantity`.");
    expect(body).toContain("**Hiddenness:** needs-context");
    expect(parseBugIssueBody(body)?.bug).toEqual(bug);
    expect(renderBugIssueBody(ref, sampleBug())).not.toContain("diff-only review");
  });

  it("returns null for bodies without the marker", () => {
    expect(parseBugIssueBody("plain issue")).toBeNull();
  });

  it("keeps marker info but null bug when the JSON block is broken", () => {
    const body = renderBugIssueBody(ref, sampleBug()).replace(/"severity": "high"/, '"severity": "huge"');
    const parsed = parseBugIssueBody(body);
    expect(parsed?.pr).toBe(12);
    expect(parsed?.bug).toBeNull();
  });
});
