import { describe, expect, it } from "vitest";
import type { Verification } from "../../src/types.js";
import { verifyIssuesSequentially, type VerifyActions, type VerifyTarget } from "../../src/verify-issues-sequentially.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const target = (number: number): VerifyTarget => ({ number, bug: sampleBug() });
const verdict = (v: Verification["verdict"]): Verification => ({ verdict: v, observations: ["o"], artifacts: [], summary: "s" });

/** Records every GitHub call in order; `verify` and `fail` are scripted per issue. */
function fakeActions(script: Record<number, Verification | Error>, fail: { comment?: number; labels?: number; close?: number } = {}) {
  const calls: string[] = [];
  const actions: VerifyActions = {
    log: () => undefined,
    verify: async (i) => {
      const r = script[i.number];
      if (!r || r instanceof Error) throw r ?? new Error("no script");
      return r;
    },
    renderComment: (i, v) => `comment ${i.number} ${v.verdict}`,
    comment: async (n) => {
      calls.push(`comment #${n}`);
      if (fail.comment === n) throw new Error("HTTP 502");
    },
    editLabels: async (n, add, remove) => {
      calls.push(`labels #${n} +${add.join(",")} -${remove.join(",")}`);
      if (fail.labels === n) throw new Error("HTTP 502");
    },
    close: async (n) => {
      calls.push(`close #${n}`);
      if (fail.close === n) throw new Error("HTTP 502");
    },
  };
  return { actions, calls };
}

describe("verifyIssuesSequentially", () => {
  it("records verdicts in order comment -> labels -> close", async () => {
    const { actions, calls } = fakeActions({ 1: verdict("reproduced"), 2: verdict("not-reproduced"), 3: verdict("inconclusive") });
    const out = await verifyIssuesSequentially([target(1), target(2), target(3)], actions, { dryRun: false });
    expect(calls).toEqual([
      "comment #1", "labels #1 +bug-confirmed -predicted",
      "comment #2", "labels #2 +bug-not-reproduced -predicted", "close #2",
      "comment #3", "labels #3 +needs-human -predicted",
    ]);
    expect(out.failures).toEqual([]);
    expect(out.verified.map((v) => [v.issue, v.applied])).toEqual([[1, true], [2, true], [3, true]]);
  });

  it("a re-verify replaces the older verdict label instead of keeping both", async () => {
    const { actions, calls } = fakeActions({ 1: verdict("reproduced") });
    await verifyIssuesSequentially([{ ...target(1), labels: ["bug-first", "predicted", "bug-not-reproduced"] }], actions, { dryRun: false });
    expect(calls).toEqual(["comment #1", "labels #1 +bug-confirmed -predicted,bug-not-reproduced"]);
  });

  it("leaves an issue untouched when the runner throws, continues, and reports the failure", async () => {
    const { actions, calls } = fakeActions({ 1: new Error("claude timed out after 600000ms"), 2: verdict("reproduced") });
    const out = await verifyIssuesSequentially([target(1), target(2)], actions, { dryRun: false });
    expect(calls.filter((c) => c.includes("#1"))).toEqual([]);
    expect(calls).toEqual(["comment #2", "labels #2 +bug-confirmed -predicted"]);
    expect(out.failures).toEqual(["#1: verifier failed: claude timed out after 600000ms"]);
    expect(out.verified.map((v) => v.issue)).toEqual([2]);
  });

  it("keeps `predicted` when commenting fails and moves on to the next issue", async () => {
    const { actions, calls } = fakeActions({ 1: verdict("not-reproduced"), 2: verdict("reproduced") }, { comment: 1 });
    const out = await verifyIssuesSequentially([target(1), target(2)], actions, { dryRun: false });
    expect(calls).toEqual(["comment #1", "comment #2", "labels #2 +bug-confirmed -predicted"]);
    expect(out.failures).toEqual(["#1: GitHub update failed: HTTP 502"]);
    expect(out.verified.map((v) => [v.issue, v.applied])).toEqual([[1, false], [2, true]]);
  });

  it("counts the verdict as recorded once labels are applied even if closing fails", async () => {
    const { actions } = fakeActions({ 1: verdict("not-reproduced") }, { close: 1 });
    const out = await verifyIssuesSequentially([target(1)], actions, { dryRun: false });
    expect(out.verified[0]!.applied).toBe(true);
    expect(out.failures).toHaveLength(1);
  });

  it("treats a toolingFailure result like a runner failure: no comment, no labels, reported", async () => {
    const tooling: Verification = { ...verdict("inconclusive"), toolingFailure: true, toolingFailureReason: "Playwright MCP tools unavailable" };
    const { actions, calls } = fakeActions({ 1: tooling, 2: verdict("inconclusive") });
    const out = await verifyIssuesSequentially([target(1), target(2)], actions, { dryRun: false });
    expect(calls).toEqual(["comment #2", "labels #2 +needs-human -predicted"]);
    expect(out.failures).toEqual(["#1: verifier tooling failed: Playwright MCP tools unavailable"]);
    expect(out.verified.map((v) => v.issue)).toEqual([2]);
  });

  it("makes no GitHub calls in dry-run", async () => {
    const { actions, calls } = fakeActions({ 1: verdict("reproduced") });
    const out = await verifyIssuesSequentially([target(1)], actions, { dryRun: true });
    expect(calls).toEqual([]);
    expect(out.verified[0]!.applied).toBe(false);
  });
});
