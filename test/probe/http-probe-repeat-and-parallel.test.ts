import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/probe/http-probe-execute.js";
import { parseProbeArgs, ProbeUsageError, readProbeEnv } from "../../src/probe/http-probe-request.js";
import { PROBE_TIMEOUT_MS } from "../../src/probe/http-probe-execute.js";
import { executeRepeated, MAX_REPEAT_OUTPUT_CHARS, SEQUENTIAL_BUDGET_MS, summaryHeaders } from "../../src/probe/http-probe-repeat.js";
import { runProbeCli } from "../../src/verify-http-probe-cli.js";

const envFor = (dir: string) => ({ AOA_ALLOWED_ORIGINS: JSON.stringify({ api: "https://api.staging.example.com" }), AOA_ARTIFACT_DIR: dir });
const probeEnv = readProbeEnv(envFor("/unused"));

async function run(argv: string[], fetchFn: FetchFn) {
  const dir = mkdtempSync(join(tmpdir(), "aoa-probe-repeat-"));
  let out = "";
  const code = await runProbeCli(argv, envFor(dir), (s) => (out += s), fetchFn);
  return { code, out, dir };
}

describe("--repeat / --parallel parsing", () => {
  it("defaults to one sequential request and accepts flags in any position", () => {
    expect(parseProbeArgs(["GET", "/x"], probeEnv)).toMatchObject({ repeat: 1, parallel: false });
    expect(parseProbeArgs(["POST", "/x", "--parallel", "--json", "{}", "--repeat", "20"], probeEnv)).toMatchObject({ repeat: 20, parallel: true, jsonBody: "{}" });
    expect(parseProbeArgs(["GET", "/x", "--repeat", "3"], probeEnv)).toMatchObject({ repeat: 3, parallel: false });
  });

  it("rejects out-of-range or non-integer counts, and --parallel without a repeat", () => {
    for (const argv of [["--repeat", "0"], ["--repeat", "21"], ["--repeat", "2.5"], ["--repeat", "-3"], ["--repeat", "1e1"], ["--repeat"], ["--parallel"], ["--parallel", "--repeat", "1"]]) {
      expect(() => parseProbeArgs(["GET", "/x", ...argv], probeEnv), argv.join(" ")).toThrow(ProbeUsageError);
    }
  });

  it("keeps the origin lock for repeated requests", async () => {
    let calls = 0;
    const r = await run(["GET", "https://evil.example.net/x", "--repeat", "5", "--parallel"], (async () => { calls++; return new Response(""); }) as FetchFn);
    expect(r.code).toBe(2);
    expect(calls).toBe(0);
  });
});

describe("repeated probe execution", () => {
  it("sends copies concurrently with --parallel, saves each exchange and prints a tally", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let n = 0;
    const f = (async () => {
      const mine = ++n;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return mine === 1 ? new Response('{"ok":true}', { status: 201, statusText: "Created" }) : new Response('{"error":"taken"}', { status: 409, statusText: "Conflict" });
    }) as FetchFn;
    const r = await run(["POST", "/coupons/redeem", "--json", '{"code":"W"}', "--repeat", "4", "--parallel"], f);
    expect(r.code).toBe(0);
    expect(maxInFlight).toBe(4);
    expect(r.out).toContain("POST https://api.staging.example.com/coupons/redeem x4 in parallel");
    expect(r.out).toContain("[1/4] status: 201 Created");
    expect(r.out).toContain('body: {"error":"taken"}');
    expect(r.out).toContain("statuses: 201 x1, 409 x3");
    expect(readdirSync(r.dir).filter((f) => f.startsWith("probe-")).sort()).toEqual(["probe-001.json", "probe-002.json", "probe-003.json", "probe-004.json"]);
    expect(readFileSync(join(r.dir, "manifest.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);
  });

  it("sends copies one after another without --parallel", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const f = (async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response("ok", { status: 200, statusText: "OK" });
    }) as FetchFn;
    const r = await run(["GET", "/x", "--repeat", "3"], f);
    expect(r.code).toBe(0);
    expect(maxInFlight).toBe(1);
    expect(r.out).toContain("x3 sequentially");
    expect(r.out).toContain("statuses: 200 x3");
  });

  it("reports failed copies, keeps the successful exchanges and exits 1", async () => {
    let n = 0;
    const f = (async () => {
      if (++n === 2) throw new Error("ECONNRESET");
      return new Response("ok", { status: 200 });
    }) as FetchFn;
    const r = await run(["GET", "/x", "--repeat", "3", "--parallel"], f);
    expect(r.code).toBe(1);
    expect(r.out).toContain("[2/3] failed: ECONNRESET");
    expect(r.out).toContain("statuses: 200 x2, failed x1");
    expect(readdirSync(r.dir).filter((f) => f.startsWith("probe-"))).toHaveLength(2);
  });

  it("summarises long bodies so N copies stay within the print budget", async () => {
    const r = await run(["GET", "/x", "--repeat", "20"], (async () => new Response("y".repeat(5000), { status: 200 })) as FetchFn);
    expect(r.out).toContain("[... truncated, 5000 chars in total]");
    expect(r.out).not.toContain("full body in");
    expect(r.out.length).toBeLessThan(40_000);
  });

  it("prints the headers that tell copies apart, bounded in size", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response("", {
        status: 201, statusText: "Created",
        headers: { Location: `/orders/${n}`, ETag: `"v${n}"`, "X-RateLimit-Remaining": String(10 - n), "Retry-After": "3", "Set-Cookie": "sid=secret", "X-Trace": "noise" },
      });
    }) as FetchFn;
    const r = await run(["POST", "/orders", "--json", "{}", "--repeat", "2", "--parallel"], f);
    expect(r.out).toMatch(/\[1\/2\] status: 201 Created[^\n]*\n  headers: [^\n]*location: \/orders\/1/);
    expect(r.out).toContain("location: /orders/2");
    expect(r.out).toMatch(/etag: "v1"/);
    expect(r.out).toContain("x-ratelimit-remaining: 9");
    expect(r.out).toContain("retry-after: 3");
    expect(r.out).not.toContain("sid=secret");
    expect(r.out).not.toContain("x-trace");
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`x-ratelimit-h${i}`, "v".repeat(500)]));
    const lines = summaryHeaders(many);
    expect(lines).toHaveLength(12);
    expect(lines[0]!.length).toBeLessThan(240);
  });

  it("keeps a sequential repeat under the agent's 2-minute Bash timeout", () => {
    expect(SEQUENTIAL_BUDGET_MS + PROBE_TIMEOUT_MS).toBeLessThanOrEqual(100_000);
  });

  it("caps the whole repeat output and keeps the status tally", async () => {
    const headers = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`x-ratelimit-h${i}`, "v".repeat(300)]));
    const r = await run(["GET", "/x", "--repeat", "20", "--parallel"], (async () => new Response("b".repeat(5000), { status: 200, headers })) as FetchFn);
    expect(r.out.length).toBeLessThanOrEqual(MAX_REPEAT_OUTPUT_CHARS + 100);
    expect(r.out).toMatch(/headers: [^\n]{400}…\n/);
    expect(r.out.trimEnd().endsWith("statuses: 200 x20")).toBe(true);
    const cap = /\[\.\.\. output capped at 20000 chars: copies (\d+)-20 not shown/.exec(r.out);
    if (cap) expect(Number(cap[1])).toBeGreaterThan(5);
    else expect(r.out).toContain("[20/20]");
  });

  it("keeps the origin lock on redirects inside each repeated copy", async () => {
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      return new Response(null, { status: 302, headers: { location: "https://evil.example.net/steal" } });
    }) as FetchFn;
    const r = await run(["GET", "/x", "--repeat", "3", "--parallel"], f);
    expect(r.code).toBe(0);
    expect(urls).toEqual(Array(3).fill("https://api.staging.example.com/x"));
    expect(r.out).toContain("statuses: 302 x3");
    expect(r.out).toContain("location: https://evil.example.net/steal");
  });

  it("stops sending sequential copies once the time budget is used up", async () => {
    let clock = 0;
    let calls = 0;
    const f = (async () => {
      calls++;
      clock += 40_000;
      return new Response("ok", { status: 200 });
    }) as FetchFn;
    const req = parseProbeArgs(["GET", "/slow", "--repeat", "5"], probeEnv);
    const out = await executeRepeated(req, probeEnv.allowedOrigins, mkdtempSync(join(tmpdir(), "aoa-probe-repeat-")), f, () => clock);
    expect(calls).toBe(Math.ceil(SEQUENTIAL_BUDGET_MS / 40_000));
    expect(out.filter((o) => !o.ok).map((o) => (o.ok ? "" : o.error))).toEqual(Array(5 - calls).fill(`not sent: the ${SEQUENTIAL_BUDGET_MS / 1000}s --repeat time budget was used up`));
  });

  it("reports a copy whose exchange could not be saved without losing the others", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aoa-probe-repeat-"));
    const req = parseProbeArgs(["GET", "/x", "--repeat", "2", "--parallel"], probeEnv);
    const out = await executeRepeated(req, probeEnv.allowedOrigins, join(dir, "missing", "\0bad"), (async () => new Response("ok")) as FetchFn);
    expect(out.every((o) => !o.ok && /received but not saved/.test(o.error))).toBe(true);
  });
});
