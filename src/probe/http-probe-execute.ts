/**
 * Executes one validated probe request: fetch with a 30s timeout, redirects
 * followed only while they stay on allowed origins, and the full exchange saved
 * as JSON evidence in the artifact directory.
 */
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assertAllowedUrl, type ProbeRequest } from "./http-probe-request.js";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export const PROBE_TIMEOUT_MS = 30_000;
/**
 * JSON-lines list of the exchanges this probe saved, in the artifact dir. aoa lists
 * probe evidence from it, so a file the model managed to write elsewhere is never
 * presented as a probe exchange.
 */
export const PROBE_MANIFEST_FILE = "manifest.jsonl";
export const PROBE_FILE_RE = /^probe-\d+\.json$/;
export const MAX_REDIRECTS = 5;
/** Body printed to the model; the saved artifact keeps up to MAX_SAVED_BODY_CHARS. */
export const MAX_PRINTED_BODY_CHARS = 20 * 1024;
const MAX_SAVED_BODY_CHARS = 5 * 1024 * 1024;

export interface ProbeExchange {
  request: { method: string; url: string; headers: Record<string, string>; body?: string };
  response: { status: number; statusText: string; url: string; headers: Record<string, string>; body: string; bodyTruncated: boolean };
  redirects: string[];
  durationMs: number;
}

export async function executeProbe(req: ProbeRequest, allowed: Set<string>, fetchFn: FetchFn = fetch): Promise<ProbeExchange> {
  const started = Date.now();
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  let method: string = req.method;
  let body = req.jsonBody;
  let url = req.url;
  const redirects: string[] = [];
  for (;;) {
    const res = await fetchFn(url.toString(), { method, headers: req.headers, body, redirect: "manual", signal });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location && redirects.length < MAX_REDIRECTS) {
      const next = new URL(location, url);
      try {
        assertAllowedUrl(next, allowed);
      } catch {
        // Off-origin redirect: report it as the final response instead of following.
        return finish(req, res, url, redirects, started);
      }
      await res.body?.cancel();
      redirects.push(`${res.status} ${next.toString()}`);
      // Browsers switch to GET (dropping the body) for 303, and for 301/302 after POST.
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      url = next;
      continue;
    }
    return finish(req, res, url, redirects, started);
  }
}

async function finish(req: ProbeRequest, res: Response, finalUrl: URL, redirects: string[], started: number): Promise<ProbeExchange> {
  const text = req.method === "HEAD" ? "" : await res.text();
  return {
    request: { method: req.method, url: req.url.toString(), headers: req.headers, ...(req.jsonBody !== undefined ? { body: req.jsonBody } : {}) },
    response: {
      status: res.status,
      statusText: res.statusText,
      url: finalUrl.toString(),
      headers: Object.fromEntries(res.headers.entries()),
      body: text.slice(0, MAX_SAVED_BODY_CHARS),
      bodyTruncated: text.length > MAX_SAVED_BODY_CHARS,
    },
    redirects,
    durationMs: Date.now() - started,
  };
}

/** Writes the exchange as `probe-NNN.json` (never overwriting) and records it in the manifest. */
export function saveExchange(dir: string, exchange: ProbeExchange): string {
  mkdirSync(dir, { recursive: true });
  const used = readdirSync(dir)
    .map((f) => /^probe-(\d+)\.json$/.exec(f)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number);
  let n = used.length ? Math.max(...used) + 1 : 1;
  for (;;) {
    const path = join(dir, `probe-${String(n).padStart(3, "0")}.json`);
    try {
      writeFileSync(path, `${JSON.stringify(exchange, null, 2)}\n`, { flag: "wx" });
      appendFileSync(join(dir, PROBE_MANIFEST_FILE), `${JSON.stringify({ file: basename(path) })}\n`);
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      n++;
    }
  }
}

/** Human/model-readable output: status, headers, body (truncated) and the saved path. */
export function formatExchange(x: ProbeExchange, savedPath: string): string {
  const r = x.response;
  const body = r.body.length > MAX_PRINTED_BODY_CHARS
    ? `${r.body.slice(0, MAX_PRINTED_BODY_CHARS)}\n[... body truncated: ${r.body.length} chars, full body in ${savedPath}]`
    : r.body;
  return [
    `${x.request.method} ${x.request.url}`,
    ...x.redirects.map((rd) => `redirect: ${rd}`),
    `status: ${r.status} ${r.statusText} (${x.durationMs}ms)`,
    "headers:",
    ...Object.entries(r.headers).map(([k, v]) => `  ${k}: ${v}`),
    "body:",
    body,
    `saved: ${savedPath}`,
  ].join("\n");
}
