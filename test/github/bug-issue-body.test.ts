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
});

describe("issue body", () => {
  it("round-trips marker and bug JSON, even with backticks in text", () => {
    const bug = sampleBug();
    const body = renderBugIssueBody(12, bug);
    expect(body).toContain(bugMarker(12, bugFingerprint(12, bug)));
    expect(body.split("```json").length).toBe(2);
    expect(parseBugIssueBody(body)).toEqual({ pr: 12, fp: bugFingerprint(12, bug), bug });
  });

  it("returns null for bodies without the marker", () => {
    expect(parseBugIssueBody("plain issue")).toBeNull();
  });

  it("keeps marker info but null bug when the JSON block is broken", () => {
    const body = renderBugIssueBody(12, sampleBug()).replace(/"severity": "high"/, '"severity": "huge"');
    const parsed = parseBugIssueBody(body);
    expect(parsed?.pr).toBe(12);
    expect(parsed?.bug).toBeNull();
  });
});
