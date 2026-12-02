import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/probe/http-probe-execute.js";
import { parseProbeArgs, ProbeUsageError, readProbeEnv } from "../../src/probe/http-probe-request.js";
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
    expect(r.out).toContain("[... 5000 chars, full body in");
    expect(r.out.length).toBeLessThan(40_000);
  });
});
