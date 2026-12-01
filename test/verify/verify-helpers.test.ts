import { describe, expect, it } from "vitest";
import type { BugIssue } from "../../src/github/bug-issues.js";
import { buildVerifyPrompt } from "../../src/llm/verify-prompt.js";
import { playwrightMcpConfig } from "../../src/llm/verify-sandbox.js";
import { formatVerdictTable, renderVerificationComment } from "../../src/report/console-and-comment-formatters.js";
import type { ResolvedConfig } from "../../src/types.js";
import { artifactDirFor, selectIssuesToClose, selectIssuesToVerify, VERDICT_LABEL } from "../../src/verify.js";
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
  it("closes open not-reproduced leftovers but never an issue a human reopened", () => {
    const picked = selectIssuesToClose([
      issue(1, ["bug-first", "bug-not-reproduced"]),
      { ...issue(2, ["bug-first", "bug-not-reproduced"]), stateReason: "reopened" },
      { ...issue(3, ["bug-first", "bug-not-reproduced"]), state: "CLOSED" },
      issue(4, ["bug-first", "bug-not-reproduced", "predicted"]),
    ]);
    expect(picked.map((i) => i.number)).toEqual([1]);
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
