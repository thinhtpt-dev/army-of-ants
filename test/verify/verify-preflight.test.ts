import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { chromiumInstallLocation, needsBrowser, summarizeFailureOutput, realPreflightChecks, runVerifyPreflight, type PreflightChecks } from "../../src/verify-preflight.js";
import { sampleBug } from "../github/sample-bug-fixture.js";

const services = [
  { name: "api", deployedUrl: "https://api.example.com", integratesWith: [] },
  { name: "web", deployedUrl: "https://web.example.com", integratesWith: [] },
];
const browserBug = sampleBug({ repro: [{ kind: "browser", service: "web", target: "/cart", action: "click", expectBug: "overlap" }] });

const checks = (over: Partial<PreflightChecks> = {}): PreflightChecks => ({
  reachable: vi.fn(async () => undefined),
  probeRunnable: vi.fn(async () => undefined),
  playwrightReady: vi.fn(async () => undefined),
  ...over,
});

describe("runVerifyPreflight", () => {
  it("passes when every check passes and skips Playwright without browser steps", async () => {
    const c = checks();
    expect(await runVerifyPreflight({ services, probePath: "/p.js", bugs: [sampleBug()] }, c)).toEqual([]);
    expect(c.reachable).toHaveBeenCalledTimes(2);
    expect(c.playwrightReady).not.toHaveBeenCalled();
  });

  it("reports every failing check, including Playwright when a browser step is pending", async () => {
    const fail = (m: string) => async () => {
      throw new Error(m);
    };
    const c = checks({
      reachable: async (u) => (u.includes("web") ? fail("fetch failed")() : undefined),
      probeRunnable: fail("node /p.js exited 1: Cannot find module"),
      playwrightReady: fail("Chromium is not installed"),
    });
    expect(await runVerifyPreflight({ services, probePath: "/p.js", bugs: [sampleBug(), browserBug] }, c)).toEqual([
      "deployedUrl https://web.example.com unreachable: fetch failed",
      "HTTP probe not runnable: node /p.js exited 1: Cannot find module",
      "Playwright not ready: Chromium is not installed",
    ]);
    expect(needsBrowser([browserBug])).toBe(true);
  });

  it("parses the Chromium install location from the dry-run output", () => {
    const out = [
      "Chrome for Testing 159.0.8154.6 (playwright chromium v1255)",
      "  Install location:    /Users/me/Library/Caches/ms-playwright/chromium-1255",
      "  Download url:        https://cdn.example/x.zip",
      "",
      "Chrome Headless Shell 159.0.8154.6 (playwright chromium-headless-shell v1255)",
      "  Install location:    /Users/me/Library/Caches/ms-playwright/chromium_headless_shell-1255",
    ].join("\n");
    expect(chromiumInstallLocation(out)).toBe("/Users/me/Library/Caches/ms-playwright/chromium-1255");
    expect(chromiumInstallLocation("nothing")).toBeUndefined();
  });

  it("condenses a stack trace to its error line", () => {
    expect(summarizeFailureOutput("node:internal/x:1\n  throw err;\n\nError: Cannot find module '/p.js'\n    at f (x:1)")).toBe("Error: Cannot find module '/p.js'");
    expect(summarizeFailureOutput("\n npm ERR! network\n")).toBe("npm ERR! network");
  });
});

describe("reachability check", () => {
  it("accepts any HTTP response (even 500) and rejects a refused connection", async () => {
    const server = createServer((_, res) => res.writeHead(500).end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await expect(realPreflightChecks.reachable(url)).resolves.toBeUndefined();
    await new Promise<void>((r) => server.close(() => r()));
    await expect(realPreflightChecks.reachable(url)).rejects.toThrow();
  });
});
