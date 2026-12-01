import { describe, expect, it } from "vitest";
import type { BugIssue } from "../../src/github/bug-issues.js";
import { buildVerifyPrompt, playwrightMcpConfig } from "../../src/llm/verify-prompt.js";
import { formatVerdictTable, renderVerificationComment } from "../../src/report/console-and-comment-formatters.js";
import type { ResolvedConfig } from "../../src/types.js";
import { artifactDirFor, selectIssuesToVerify, VERDICT_LABEL } from "../../src/verify.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const issue = (number: number, labels: string[], bug = sampleBug()): BugIssue => ({
  number, labels, bug, pr: 12, fp: "abcdefabcdef", title: "t", url: "u", state: "OPEN",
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
  it("includes URLs, bug JSON, artifact dir and strict verdict rules", () => {
    const p = buildVerifyPrompt({ issue: 7, bug: sampleBug(), services: [{ name: "orders", deployedUrl: "https://o.example.com", integratesWith: [] }], artifactDir: "/art/7" });
    expect(p).toContain("orders: https://o.example.com");
    expect(p).toContain('"target": "/api/orders"');
    expect(p).toContain("/art/7");
    expect(p).toMatch(/"reproduced": you actually OBSERVED/);
  });

  it("writes a headless isolated Playwright MCP server pointed at the artifact dir", () => {
    const c = JSON.parse(playwrightMcpConfig("/art/7"));
    expect(c.mcpServers.playwright).toEqual({
      command: "npx",
      args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--output-dir", "/art/7"],
    });
  });
});
