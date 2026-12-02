/**
 * Sends N copies of one validated probe request, concurrently (`--parallel`, for races
 * and double submits) or one after another (for rate limits, retries and staleness).
 * Every completed exchange is saved; a failed copy is reported without hiding the others.
 */
import { executeProbe, saveExchange, type FetchFn, type ProbeExchange } from "./http-probe-execute.js";
import type { ProbeRequest } from "./http-probe-request.js";

export type RepeatOutcome =
  | { ok: true; exchange: ProbeExchange; saved: string }
  | { ok: false; error: string };

/** Body chars shared by all copies' summaries, and the floor per copy. */
const BODY_SUMMARY_BUDGET = 10_000;
const MIN_SUMMARY_CHARS = 256;
/** Whole `--repeat` output cap, like the single-request body cap; the status tally is always printed. */
export const MAX_REPEAT_OUTPUT_CHARS = 20_000;
/**
 * No new sequential copy starts after this long. A copy started just before it may still take
 * PROBE_TIMEOUT_MS, so the command ends within about 95s, under the agent's 2-minute Bash timeout.
 */
export const SEQUENTIAL_BUDGET_MS = 65_000;

/**
 * Response headers that tell copies apart: created resource, rate limiting, caching,
 * idempotent replays. Printed per copy instead of all headers to keep N copies readable.
 */
const SUMMARY_HEADER = /^(?:location|content-type|content-length|etag|last-modified|age|cache-control|expires|x-cache|retry-after|x-ratelimit-.+|ratelimit(?:-.+)?|idempotent-replayed|idempotency-key)$/;
const MAX_SUMMARY_HEADERS = 12;
const MAX_HEADER_VALUE_CHARS = 200;
const MAX_HEADER_LINE_CHARS = 400;

export async function executeRepeated(
  req: ProbeRequest,
  allowed: Set<string>,
  artifactDir: string,
  fetchFn: FetchFn,
  now: () => number = Date.now,
): Promise<RepeatOutcome[]> {
  const fail = (e: unknown): RepeatOutcome => ({ ok: false, error: e instanceof Error ? e.message : String(e) });
  const save = (exchange: ProbeExchange): RepeatOutcome => {
    try {
      return { ok: true, exchange, saved: saveExchange(artifactDir, exchange) };
    } catch (e) {
      return fail(new Error(`response ${exchange.response.status} received but not saved: ${e instanceof Error ? e.message : String(e)}`));
    }
  };
  if (req.parallel) {
    const settled = await Promise.allSettled(Array.from({ length: req.repeat }, () => executeProbe(req, allowed, fetchFn)));
    // Saved after all settle, in copy order, so probe-NNN numbering follows the copy index.
    return settled.map((s) => (s.status === "fulfilled" ? save(s.value) : fail(s.reason)));
  }
  const started = now();
  const out: RepeatOutcome[] = [];
  for (let n = 0; n < req.repeat; n++) {
    if (now() - started >= SEQUENTIAL_BUDGET_MS) {
      out.push(fail(new Error(`not sent: the ${SEQUENTIAL_BUDGET_MS / 1000}s --repeat time budget was used up`)));
      continue;
    }
    try {
      out.push(save(await executeProbe(req, allowed, fetchFn)));
    } catch (e) {
      out.push(fail(e));
    }
  }
  return out;
}

/** The SUMMARY_HEADER subset of a response, bounded in count and value length. */
export function summaryHeaders(headers: Record<string, string>): string[] {
  return Object.entries(headers)
    .filter(([k]) => SUMMARY_HEADER.test(k.toLowerCase()))
    .slice(0, MAX_SUMMARY_HEADERS)
    .map(([k, v]) => `${k}: ${v.length > MAX_HEADER_VALUE_CHARS ? `${v.slice(0, MAX_HEADER_VALUE_CHARS)}…` : v}`);
}

/** One block per copy (status, timing, key headers, body summary, saved path) and a status tally. */
export function formatRepeated(req: ProbeRequest, outcomes: RepeatOutcome[]): string {
  const limit = Math.max(MIN_SUMMARY_CHARS, Math.floor(BODY_SUMMARY_BUDGET / outcomes.length));
  const tally = new Map<string, number>();
  const blocks = outcomes.map((o, idx) => {
    const head = `[${idx + 1}/${outcomes.length}]`;
    if (!o.ok) {
      tally.set("failed", (tally.get("failed") ?? 0) + 1);
      return `${head} failed: ${o.error}`;
    }
    const r = o.exchange.response;
    tally.set(String(r.status), (tally.get(String(r.status)) ?? 0) + 1);
    // The verifier cannot open saved files, so say only that the body was cut here.
    const body = r.body.length > limit ? `${r.body.slice(0, limit)} [... truncated, ${r.body.length} chars in total]` : r.body;
    const headerLine = summaryHeaders(r.headers).join(" | ");
    const headers = headerLine.length > MAX_HEADER_LINE_CHARS ? `${headerLine.slice(0, MAX_HEADER_LINE_CHARS)}…` : headerLine;
    return [
      `${head} status: ${r.status} ${r.statusText} (${o.exchange.durationMs}ms)`,
      ...o.exchange.redirects.map((rd) => `  redirect: ${rd}`),
      ...(headers ? [`  headers: ${headers}`] : []),
      `  body: ${body}`,
      `  saved: ${o.saved}`,
    ].join("\n");
  });
  const title = `${req.method} ${req.url.toString()} x${req.repeat} ${req.parallel ? "in parallel" : "sequentially"}`;
  const statuses = `statuses: ${[...tally].map(([s, n]) => `${s} x${n}`).join(", ")}`;
  const shown: string[] = [];
  let size = title.length + statuses.length + 200;
  for (const b of blocks) {
    if (size + b.length + 1 > MAX_REPEAT_OUTPUT_CHARS) {
      shown.push(`[... output capped at ${MAX_REPEAT_OUTPUT_CHARS} chars: copies ${shown.length + 1}-${blocks.length} not shown; the statuses line covers all copies]`);
      break;
    }
    shown.push(b);
    size += b.length + 1;
  }
  return [title, ...shown, statuses].join("\n");
}
