import { describe, expect, it } from "vitest";
import { renderBugIssueBody } from "../../src/github/bug-issue-body.js";
import { issueListPath, parseBugIssueLines } from "../../src/github/bug-issues.js";
import { OUTPUT_LIMIT_ERROR } from "../../src/github/gh-cli.js";
import { assembleDiffFromFiles, getPrDiffWithFallback, isDiffTooLargeError, type GhRunner } from "../../src/github/pr-diff-with-file-patch-fallback.js";
import { findOwnMarkerCommentId } from "../../src/github/own-marker-comment.js";
import { PR_SUMMARY_MARKER } from "../../src/github/pr-summary-comment.js";
import { sampleBug } from "./sample-bug-fixture.js";

const ref = { owner: "acme", repo: "shop", number: 12 };
const line = (o: Record<string, unknown>) => JSON.stringify(o);

describe("issue listing via gh api --paginate", () => {
  it("targets the REST issues endpoint with the root label, all states, 100 per page", () => {
    expect(issueListPath("acme/shop")).toBe("repos/acme/shop/issues?labels=bug-first&state=all&per_page=100");
  });

  it("skips pull requests and other PRs' issues, normalises state", () => {
    const mine = renderBugIssueBody(ref, sampleBug());
    const other = renderBugIssueBody({ ...ref, number: 99 }, sampleBug());
    const out = [
      line({ number: 5, title: "b", body: mine, state: "closed", url: "u5", labels: ["bug-first", "bug-not-reproduced"], isPr: false }),
      line({ number: 3, title: "a", body: mine, state: "open", url: "u3", labels: ["bug-first", "predicted"], stateReason: "reopened", isPr: false }),
      line({ number: 4, title: "pr", body: mine, state: "open", url: "u4", labels: ["bug-first"], isPr: true }),
      line({ number: 6, title: "x", body: other, state: "open", url: "u6", labels: ["bug-first"], isPr: false }),
      line({ number: 7, title: "y", body: null, state: "open", url: "u7", labels: [], isPr: false }),
      "",
    ].join("\n");
    const issues = parseBugIssueLines(out, ref, "acme/shop");
    expect(issues.map((i) => [i.number, i.state])).toEqual([[3, "OPEN"], [5, "CLOSED"]]);
    expect(issues[0]!.labels).toEqual(["bug-first", "predicted"]);
    expect(issues.map((i) => i.stateReason)).toEqual(["reopened", null]);
  });
});

describe("PR summary comment author filter", () => {
  const out = [
    line({ id: 1, body: `${PR_SUMMARY_MARKER}\nmine`, login: "aoa-bot" }),
    line({ id: 2, body: `${PR_SUMMARY_MARKER}\nspoofed`, login: "mallory" }),
    line({ id: 3, body: "unrelated", login: "aoa-bot" }),
    line({ id: 4, body: `${PR_SUMMARY_MARKER}\nactions`, login: "github-actions[bot]" }),
    line({ id: 5, body: `${PR_SUMMARY_MARKER}\nother app`, login: "other-app[bot]" }),
  ].join("\n");

  it("only matches marker comments by the exact login", () => {
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "aoa-bot")).toBe(1);
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "someone-else")).toBeUndefined();
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "AOA-BOT")).toBeUndefined();
  });

  it("matches a bot only by its exact [bot] login, never any bot", () => {
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "github-actions[bot]")).toBe(4);
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "other-app[bot]")).toBe(5);
    expect(findOwnMarkerCommentId(out, PR_SUMMARY_MARKER, "github-actions")).toBeUndefined();
  });
});

describe("PR diff fallback", () => {
  it("recognises too-large errors and the output cap", () => {
    expect(isDiffTooLargeError("gh pr diff 1 exited 1: could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)")).toBe(true);
    expect(isDiffTooLargeError('{"code":"too_large"}')).toBe(true);
    expect(isDiffTooLargeError(`${OUTPUT_LIMIT_ERROR} 67108864 bytes: gh pr diff`)).toBe(true);
    expect(isDiffTooLargeError("HTTP 404: Not Found")).toBe(false);
  });

  it("assembles a unified diff from per-file patches", () => {
    const d = assembleDiffFromFiles([
      { filename: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y" },
      { filename: "new.ts", status: "added", patch: "@@ -0,0 +1 @@\n+z" },
      { filename: "img.png", status: "added", patch: null },
      { filename: "b2.ts", status: "renamed", previous_filename: "b.ts" },
    ]);
    expect(d).toContain("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n");
    expect(d).toContain("--- /dev/null\n+++ b/new.ts");
    expect(d).toContain("img.png\n--- /dev/null\n+++ b/img.png\n[army-of-ants: no patch available");
    expect(d).toContain("diff --git a/b.ts b/b2.ts");
  });

  const fakeGh = (prDiff: () => string): GhRunner & { calls: string[][] } => {
    const calls: string[][] = [];
    const fn = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr") return prDiff();
      return `${line({ filename: "a.ts", status: "modified", patch: "@@ -1 +1 @@\n-x\n+y" })}\n`;
    }) as GhRunner & { calls: string[][] };
    fn.calls = calls;
    return fn;
  };

  it("uses gh pr diff when it works", async () => {
    const gh = fakeGh(() => "diff --git a/x b/x\n");
    expect(await getPrDiffWithFallback(ref, gh)).toBe("diff --git a/x b/x\n");
    expect(gh.calls).toHaveLength(1);
  });

  it("falls back to paginated per-file patches on HTTP 406", async () => {
    const gh = fakeGh(() => { throw new Error("gh pr diff 12 exited 1: HTTP 406: diff exceeded the maximum number of lines"); });
    const d = await getPrDiffWithFallback(ref, gh);
    expect(gh.calls[1]!.slice(0, 3)).toEqual(["api", "--paginate", "repos/acme/shop/pulls/12/files?per_page=100"]);
    expect(d).toContain("+++ b/a.ts");
  });

  it("rethrows unrelated errors", async () => {
    const gh = fakeGh(() => { throw new Error("HTTP 404: Not Found"); });
    await expect(getPrDiffWithFallback(ref, gh)).rejects.toThrow(/404/);
    expect(gh.calls).toHaveLength(1);
  });
});
