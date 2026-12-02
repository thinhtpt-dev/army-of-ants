/**
 * End-to-end `verifyForPr` with gh, claude and the preflight replaced by fakes:
 * asserts which GitHub calls happen (and which never do) per scenario.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderBugIssueBody } from "../../src/github/bug-issue-body.js";
import { runGh, runGhJson } from "../../src/github/gh-cli.js";
import { resetCommentLoginCache } from "../../src/github/own-marker-comment.js";
import { runClaude } from "../../src/llm/claude-runner.js";
import type { ResolvedConfig, VerifierOutput } from "../../src/types.js";
import { verifyForPr } from "../../src/verify.js";
import { runVerifyPreflight } from "../../src/verify-preflight.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

vi.mock("../../src/github/gh-cli.js", async (orig) => ({ ...(await orig<object>()), runGh: vi.fn(), runGhJson: vi.fn() }));
vi.mock("../../src/llm/claude-runner.js", async (orig) => ({ ...(await orig<object>()), runClaude: vi.fn() }));
vi.mock("../../src/verify-preflight.js", async (orig) => ({ ...(await orig<object>()), runVerifyPreflight: vi.fn() }));
vi.mock("../../src/llm/verify-sandbox.js", async (orig) => ({
  ...(await orig<object>()),
  prepareProbeCommand: () => ({ path: "/opt/aoa/dist/verify-http-probe-cli.js", cleanup: () => undefined }),
}));

const ME = "aoa-bot";
const PR = "acme/shop#12";
const issueLine = (number: number, labels: string[], state = "open") =>
  JSON.stringify({ number, title: `t${number}`, body: renderBugIssueBody(12, sampleBug()), state, url: `u${number}`, labels, isPr: false });
const commentLine = (id: number, body: string, login: string) => JSON.stringify({ id, body, login });

/** Scripted gh: reads answer from fixtures, every call is recorded. */
function scriptGh(issues: string[], comments: Record<number, string[]> = {}) {
  const calls: string[][] = [];
  vi.mocked(runGhJson).mockImplementation(async (args: string[]) => {
    calls.push(args);
    if (args[0] === "pr") return { number: 12, url: "u", title: "t", body: "", state: "MERGED", mergedAt: "2026-12-01T00:00:00Z", headRefName: "h", baseRefName: "main", files: [] } as never;
    if (args[0] === "label") return ["bug-first", "predicted", "bug-confirmed", "bug-not-reproduced", "needs-human", "type:ui-ux", "type:performance", "type:gap", "type:edge-case"].map((name) => ({ name })) as never;
    throw new Error(`unexpected gh json call ${args.join(" ")}`);
  });
  vi.mocked(runGh).mockImplementation(async (args: string[]) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "--paginate" && args[2]!.includes("/issues?labels=")) return issues.join("\n");
    const listing = /^repos\/acme\/shop\/issues\/(\d+)\/comments$/.exec(args[1] ?? "");
    if (args[0] === "api" && listing && args[2] === "--paginate") return (comments[Number(listing[1])] ?? []).join("\n");
    return "";
  });
  const writes = () => calls.filter((a) => a.includes("-X") || (a[0] === "issue" && ["edit", "close", "comment", "create"].includes(a[1]!)) || (a[0] === "label" && a[1] === "create"));
  return { calls, writes };
}

const verdict = (over: Partial<VerifierOutput> = {}): VerifierOutput => ({ verdict: "reproduced", observations: ["POST -> 201"], summary: "Got 201.", ...over });

let cfg: ResolvedConfig;
beforeEach(() => {
  vi.clearAllMocks();
  resetCommentLoginCache();
  vi.stubEnv("AOA_GITHUB_LOGIN", ME);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const home = mkdtempSync(join(tmpdir(), "aoa-verify-"));
  cfg = {
    services: [{ name: "orders", deployedUrl: "https://orders.staging.example.com", integratesWith: [] }],
    kb: { sources: [] }, predict: { maxBugs: 8, topK: 12, maxObvious: 2 }, claude: { bin: "claude", timeoutMs: 1000 },
    home, kbDir: join(home, "kb"), dbPath: join(home, "kb.db"), configDir: home,
  };
  vi.mocked(runVerifyPreflight).mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("verifyForPr GitHub writes", () => {
  it("preflight failure: throws listing the problems and makes no GitHub write and no claude run", async () => {
    const gh = scriptGh([issueLine(5, ["bug-first", "predicted"]), issueLine(6, ["bug-first", "bug-not-reproduced"])]);
    vi.mocked(runVerifyPreflight).mockResolvedValue(["deployedUrl https://orders.staging.example.com unreachable: ECONNREFUSED"]);
    await expect(verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false })).rejects.toThrow(/preflight failed, no issue was touched[\s\S]*ECONNREFUSED/);
    expect(gh.writes()).toEqual([]);
    expect(gh.calls.some((a) => a[0] === "label")).toBe(false);
    expect(runClaude).not.toHaveBeenCalled();
  });

  it("runs claude without schema retries and posts a new verdict comment when none exists", async () => {
    const gh = scriptGh([issueLine(5, ["bug-first", "predicted"])], { 5: [commentLine(70, "<!-- aoa:verification -->\nold", "someone-else")] });
    vi.mocked(runClaude).mockResolvedValue(verdict());
    await verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false });
    expect(vi.mocked(runClaude).mock.calls[0]![1]).toMatchObject({ retries: 0, cwd: join(cfg.home, "artifacts", "acme-shop-12", "5", "playwright") });
    const writes = gh.writes();
    expect(writes[0]!.slice(0, 4)).toEqual(["api", "-X", "POST", "repos/acme/shop/issues/5/comments"]);
    expect(writes[1]).toEqual(["issue", "edit", "5", "-R", "acme/shop", "--add-label", "bug-confirmed", "--remove-label", "predicted"]);
  });

  it("edits aoa's own earlier verdict comment instead of posting a duplicate", async () => {
    const gh = scriptGh([issueLine(5, ["bug-first", "predicted"])], {
      5: [commentLine(70, "<!-- aoa:verification -->\nfirst try", ME), commentLine(71, "a human reply", "alice")],
    });
    vi.mocked(runClaude).mockResolvedValue(verdict());
    await verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false });
    const writes = gh.writes();
    expect(writes[0]!.slice(0, 4)).toEqual(["api", "-X", "PATCH", "repos/acme/shop/issues/comments/70"]);
    expect(writes.filter((a) => a.includes("POST") && a.includes("repos/acme/shop/issues/5/comments"))).toEqual([]);
  });

  it("toolingFailure: no comment or label change, issue keeps predicted, run fails", async () => {
    const gh = scriptGh([issueLine(5, ["bug-first", "predicted"])]);
    vi.mocked(runClaude).mockResolvedValue(verdict({ verdict: "inconclusive", toolingFailure: true, toolingFailureReason: "browser failed to launch" }));
    await expect(verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false })).rejects.toThrow(/#5: verifier tooling failed: browser failed to launch/);
    expect(gh.writes().filter((a) => a[0] === "issue" || a.includes("repos/acme/shop/issues/5/comments"))).toEqual([]);
  });

  it("closes an open not-reproduced issue left by a failed close, without a model run or preflight", async () => {
    const gh = scriptGh([issueLine(6, ["bug-first", "bug-not-reproduced"]), issueLine(7, ["bug-first", "bug-not-reproduced"], "closed")]);
    await verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false });
    expect(runClaude).not.toHaveBeenCalled();
    expect(runVerifyPreflight).not.toHaveBeenCalled();
    expect(gh.writes().filter((a) => a[0] === "issue")).toEqual([["issue", "close", "6", "-R", "acme/shop", "--reason", "not planned"]]);
  });

  it("unknown bot login with only leftovers to close: no write", async () => {
    vi.stubEnv("AOA_GITHUB_LOGIN", "");
    const gh = scriptGh([issueLine(6, ["bug-first", "bug-not-reproduced"])]);
    await expect(verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false })).rejects.toThrow(/login/);
    expect(gh.writes()).toEqual([]);
  });

  it("dry-run needs no bot login and writes nothing", async () => {
    vi.stubEnv("AOA_GITHUB_LOGIN", "");
    const gh = scriptGh([issueLine(6, ["bug-first", "bug-not-reproduced"])]);
    await verifyForPr(cfg, PR, { dryRun: true, allowUnmerged: false });
    expect(gh.calls.some((a) => a[1] === "user")).toBe(false);
    expect(gh.writes()).toEqual([]);
  });

  it("unknown bot login: fails before any GitHub write or model run", async () => {
    vi.stubEnv("AOA_GITHUB_LOGIN", "");
    const gh = scriptGh([issueLine(5, ["bug-first", "predicted"]), issueLine(6, ["bug-first", "bug-not-reproduced"])]);
    vi.mocked(runVerifyPreflight).mockResolvedValue([]);
    await expect(verifyForPr(cfg, PR, { dryRun: false, allowUnmerged: false })).rejects.toThrow(/login/);
    expect(gh.writes()).toEqual([]);
    expect(runClaude).not.toHaveBeenCalled();
  });
});
