import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FetchFn } from "../../src/probe/http-probe-execute.js";
import { parseProbeArgs, readProbeEnv, ProbeUsageError } from "../../src/probe/http-probe-request.js";
import { runProbeCli } from "../../src/verify-http-probe-cli.js";

const services = { api: "https://api.staging.example.com/v1", web: "http://localhost:3000" };
const envFor = (dir: string) => ({ AOA_ALLOWED_ORIGINS: JSON.stringify(services), AOA_ARTIFACT_DIR: dir });
const probeEnv = readProbeEnv(envFor("/unused"));

/** Fake fetch: replays responses in order and records every call. */
function fakeFetch(responses: Response[]): FetchFn & { calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error("unexpected extra fetch");
    return r;
  }) as FetchFn & { calls: Array<{ url: string; init: RequestInit }> };
  fn.calls = calls;
  return fn;
}

async function run(argv: string[], fetchFn: FetchFn, dir = mkdtempSync(join(tmpdir(), "aoa-probe-"))) {
  let out = "";
  const code = await runProbeCli(argv, envFor(dir), (s) => (out += s), fetchFn);
  return { code, out, dir };
}

describe("probe argument and origin validation", () => {
  it("resolves relative paths against the named (or first) service, keeping its base path", () => {
    expect(parseProbeArgs(["GET", "/orders?x=1"], probeEnv).url.toString()).toBe("https://api.staging.example.com/v1/orders?x=1");
    expect(parseProbeArgs(["get", "/cart", "--service", "web"], probeEnv).url.toString()).toBe("http://localhost:3000/cart");
    expect(parseProbeArgs(["GET", "http://localhost:3000/x"], probeEnv).url.origin).toBe("http://localhost:3000");
  });

  it("rejects other origins, non-http schemes, @args, protocol-relative and credentialed URLs", () => {
    const bad: string[][] = [
      ["GET", "https://example.com/"],
      ["GET", "https://api.staging.example.com.evil.io/"],
      ["GET", "file:///etc/passwd"],
      ["GET", "ftp://api.staging.example.com/"],
      ["GET", "//example.com/x"],
      ["GET", "orders"],
      ["POST", "/orders", "--json", "@/etc/passwd"],
      ["GET", "@/Users/me/.zshrc"],
      ["GET", "https://user:pw@api.staging.example.com/"],
      ["GET", "/x", "--service", "nope"],
      ["GET", "/x", "--data", "a=b"],
      ["TRACE", "/x"],
      ["POST", "/x", "--json", "{not json"],
      ["GET", "/x", "--json", "{}"],
      ["GET", "/x", "--header", "Bad Header"],
      ["GET"],
    ];
    for (const argv of bad) expect(() => parseProbeArgs(argv, probeEnv), argv.join(" ")).toThrow(ProbeUsageError);
  });

  it("parses headers and JSON bodies, defaulting Content-Type", () => {
    const r = parseProbeArgs(["POST", "/orders", "--header", "Accept: application/json", "--json", '{"qty":0}'], probeEnv);
    expect(r.headers).toEqual({ Accept: "application/json", "Content-Type": "application/json" });
    expect(r.jsonBody).toBe('{"qty":0}');
  });

  it("requires both env vars and an http(s) map", () => {
    expect(() => readProbeEnv({})).toThrow(/must be set/);
    expect(() => readProbeEnv({ AOA_ALLOWED_ORIGINS: '{"a":"file:///x"}', AOA_ARTIFACT_DIR: "/a" })).toThrow(/http/);
  });
});

describe("probe execution", () => {
  it("prints status/headers/body, saves the exchange as probe-NNN.json and increments", async () => {
    const f = fakeFetch([
      new Response('{"id":1}', { status: 201, statusText: "Created", headers: { "content-type": "application/json" } }),
      new Response("second", { status: 200 }),
    ]);
    const first = await run(["POST", "/orders", "--json", '{"qty":0}'], f);
    expect(first.code).toBe(0);
    expect(first.out).toContain("status: 201 Created");
    expect(first.out).toContain('{"id":1}');
    expect(f.calls[0]!.url).toBe("https://api.staging.example.com/v1/orders");
    expect(f.calls[0]!.init).toMatchObject({ method: "POST", body: '{"qty":0}', redirect: "manual" });
    const saved = JSON.parse(readFileSync(join(first.dir, "probe-001.json"), "utf8"));
    expect(saved.request).toMatchObject({ method: "POST", body: '{"qty":0}' });
    expect(saved.response).toMatchObject({ status: 201, body: '{"id":1}' });
    await run(["GET", "/orders/1"], f, first.dir);
    expect(readdirSync(first.dir).sort()).toEqual(["manifest.jsonl", "probe-001.json", "probe-002.json"]);
    // The manifest is the only source aoa trusts for probe evidence.
    expect(readFileSync(join(first.dir, "manifest.jsonl"), "utf8")).toBe('{"file":"probe-001.json"}\n{"file":"probe-002.json"}\n');
  });

  it("truncates the printed body at 20KB but saves it whole", async () => {
    const big = "x".repeat(30_000);
    const r = await run(["GET", "/big"], fakeFetch([new Response(big, { status: 200 })]));
    expect(r.out).toContain("body truncated: 30000 chars");
    expect(JSON.parse(readFileSync(join(r.dir, "probe-001.json"), "utf8")).response.body).toHaveLength(30_000);
  });

  it("follows same-origin redirects but stops at off-origin ones", async () => {
    const f = fakeFetch([
      new Response(null, { status: 302, headers: { location: "/v1/login" } }),
      new Response(null, { status: 302, headers: { location: "https://evil.example.net/steal" } }),
    ]);
    const r = await run(["GET", "/orders"], f);
    expect(f.calls.map((c) => c.url)).toEqual(["https://api.staging.example.com/v1/orders", "https://api.staging.example.com/v1/login"]);
    expect(r.out).toContain("status: 302");
    expect(r.out).toContain("location: https://evil.example.net/steal");
  });

  it("never calls fetch for rejected requests and exits 2", async () => {
    const f = fakeFetch([]);
    const r = await run(["GET", "https://example.com"], f);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/^probe rejected: origin https:\/\/example.com is not a configured service/);
    expect(f.calls).toHaveLength(0);
  });

  it("reports network failures with exit 1", async () => {
    const r = await run(["GET", "/x"], (async () => { throw new Error("ECONNREFUSED"); }) as FetchFn);
    expect(r.code).toBe(1);
    expect(r.out).toContain("probe failed: ECONNREFUSED");
  });
});
