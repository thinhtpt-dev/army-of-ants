import { describe, expect, it } from "vitest";
import type { BugIssue } from "../../src/github/bug-issues.js";
import { buildVerifyPrompt } from "../../src/llm/verify-prompt.js";
import { playwrightMcpConfig } from "../../src/llm/verify-sandbox.js";
import { formatVerdictTable, renderVerificationComment } from "../../src/report/console-and-comment-formatters.js";
import type { ResolvedConfig } from "../../src/types.js";
import { verdictSinceLastReopen } from "../../src/github/bug-issues.js";
import { artifactDirFor, selectIssuesToClose, selectIssuesToVerify, VERDICT_LABEL, withoutHumanReopens } from "../../src/verify.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const issue = (number: number, labels: string[], bug = sampleBug()): BugIssue => ({
  number, labels, bug, pr: 12, fp: "abcdefabcdef", title: "t", url: "u", state: "OPEN", stateReason: null,
});

describe("selectIssuesToVerify", () => {
  it("keeps only issues still labelled predicted with a readable bug", () => {
    const picked = selectIssuesToVerify([
      issue(1, ["bug-first", "predicted"]),
      issue(2, ["bug-first", "bug-confirmed"]),
      issue(3, ["bug-first", "predicted"], null as never),
      { ...issue(4, ["predicted"]), state: "CLOSED" },
    ]);
    expect(picked.map((i) => i.number)).toEqual([1, 4]);
  });
});

describe("selectIssuesToClose", () => {
  it("picks open not-reproduced leftovers that no longer carry predicted", () => {
    const picked = selectIssuesToClose([
      issue(1, ["bug-first", "bug-not-reproduced"]),
      { ...issue(3, ["bug-first", "bug-not-reproduced"]), state: "CLOSED" },
      issue(4, ["bug-first", "bug-not-reproduced", "predicted"]),
      issue(5, ["bug-first", "bug-not-reproduced", "bug-confirmed"]),
      issue(6, ["bug-first", "bug-not-reproduced", "needs-human"]),
    ]);
    expect(picked.map((i) => i.number)).toEqual([1]);
  });
});

describe("human reopens", () => {
  const NR = "bug-not-reproduced";
  const fresh = (events: Array<{ event: string; label?: string }>) => verdictSinceLastReopen(events, NR, "predicted");
  it("counts a verdict only if recorded after the last reopen", () => {
    expect(fresh([{ event: "labeled", label: NR }, { event: "closed" }, { event: "reopened" }])).toBe(false);
    expect(fresh([{ event: "reopened" }, { event: "labeled", label: "predicted" }, { event: "labeled", label: NR }])).toBe(true);
    // re-verify that kept an existing verdict label: only `predicted` is removed
    expect(fresh([{ event: "labeled", label: NR }, { event: "reopened" }, { event: "labeled", label: "predicted" }, { event: "unlabeled", label: "predicted" }])).toBe(true);
    expect(fresh([{ event: "reopened" }, { event: "labeled", label: "other" }])).toBe(false);
  });

  it("keeps a reopened issue open unless it got a fresh verdict, and only looks up reopened ones", async () => {
    const events = async (n: number) =>
      n === 2 ? [{ event: "labeled", label: NR }, { event: "reopened" }] : [{ event: "reopened" }, { event: "unlabeled", label: "predicted" }];
    const seen: number[] = [];
    const failures: string[] = [];
    const kept = await withoutHumanReopens({ owner: "acme", repo: "shop", number: 12 }, [
      issue(1, [NR]),
      { ...issue(2, [NR]), stateReason: "reopened" },
      { ...issue(3, [NR]), stateReason: "reopened" },
    ], failures, async (n) => (seen.push(n), events(n)));
    expect(kept.map((i) => i.number)).toEqual([1, 3]);
    expect(seen).toEqual([2, 3]);
    expect(failures).toEqual([]);
  });

  it("a failed events lookup leaves only that issue open and records a failure", async () => {
    const failures: string[] = [];
    const kept = await withoutHumanReopens({ owner: "acme", repo: "shop", number: 12 }, [
      { ...issue(2, [NR]), stateReason: "reopened" },
      issue(4, [NR]),
    ], failures, async () => {
      throw new Error("HTTP 502");
    });
    expect(kept.map((i) => i.number)).toEqual([4]);
    expect(failures).toEqual([expect.stringMatching(/^#2: .*HTTP 502/)]);
  });
});

describe("verdict handling", () => {
  it("maps verdicts to labels", () => {
    expect(VERDICT_LABEL).toEqual({ reproduced: "bug-confirmed", "not-reproduced": "bug-not-reproduced", inconclusive: "needs-human" });
  });

  it("builds the artifact dir under cfg.home", () => {
    const cfg = { home: "/h" } as ResolvedConfig;
    expect(artifactDirFor(cfg, { owner: "acme", repo: "shop", number: 12 }, 101)).toBe("/h/artifacts/acme-shop-12/101");
  });

  it("renders the verification comment and verdict table", () => {
    const v = { verdict: "reproduced" as const, observations: ["POST -> 201"], artifacts: ["/a/step-1.json"], summary: "Got 201." };
    const c = renderVerificationComment(v, "/a");
    expect(c).toContain("Bug confirmed");
    expect(c).toContain("1. POST -> 201");
    expect(c).toContain("`/a/step-1.json`");
    const table = formatVerdictTable([{ issue: 101, bug: sampleBug(), verification: v }]);
    expect(table.split("\n")[0]).toMatch(/^issue\s+verdict\s+type\s+service\s+title$/);
    expect(table).toContain("#101   reproduced  edge-case  orders");
  });
});

describe("verify prompt + MCP config", () => {
  it("includes URLs, bug JSON, exact probe usage and strict verdict rules; no curl or file writing", () => {
    const p = buildVerifyPrompt({ issue: 7, bug: sampleBug(), services: [{ name: "orders", deployedUrl: "https://o.example.com", integratesWith: [] }], probePath: "/opt/aoa/dist/verify-http-probe-cli.js" });
    expect(p).toContain("orders: https://o.example.com");
    expect(p).toContain('"target": "/api/orders"');
    expect(p).toContain("node /opt/aoa/dist/verify-http-probe-cli.js <METHOD> <path-or-absolute-url>");
    expect(p).toContain(`node /opt/aoa/dist/verify-http-probe-cli.js POST /api/orders --service orders --header "Accept: application/json" --json '{"qty":0}'`);
    expect(p).toMatch(/"reproduced": you actually OBSERVED/);
    expect(p).toContain("[--repeat N] [--parallel]");
    expect(p).toMatch(/`PARALLEL xN <METHOD> <body>` is a concurrency test: run it as ONE command with `--repeat N --parallel`/);
    expect(p).not.toMatch(/curl/);
    expect(p).not.toMatch(/artifacts:/);
  });

  it("pins a headless isolated Playwright MCP limited to the deployed origins", () => {
    const c = JSON.parse(playwrightMcpConfig("/art/7", ["https://o.example.com", "http://localhost:3000"]));
    expect(c.mcpServers.playwright).toEqual({
      command: "npx",
      args: [
        "-y", "@playwright/mcp@0.0.86", "--browser", "chromium", "--headless", "--isolated", "--no-webmcp",
        "--output-dir", "/art/7", "--allowed-origins", "https://o.example.com;http://localhost:3000",
      ],
    });
  });
});
