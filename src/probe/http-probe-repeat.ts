/**
 * Sends N copies of one validated probe request, concurrently (`--parallel`, for races
 * and double submits) or one after another (for rate limits, retries and staleness).
 * Every completed exchange is saved; a failed copy is reported without hiding the others.
 */
import { executeProbe, MAX_PRINTED_BODY_CHARS, saveExchange, type FetchFn, type ProbeExchange } from "./http-probe-execute.js";
import type { ProbeRequest } from "./http-probe-request.js";

export type RepeatOutcome =
  | { ok: true; exchange: ProbeExchange; saved: string }
  | { ok: false; error: string };

/** Per-exchange body summary length; the total stays near the single-request print cap. */
const MIN_SUMMARY_CHARS = 512;

export async function executeRepeated(
  req: ProbeRequest,
  allowed: Set<string>,
  artifactDir: string,
  fetchFn: FetchFn,
): Promise<RepeatOutcome[]> {
  const fail = (e: unknown): RepeatOutcome => ({ ok: false, error: e instanceof Error ? e.message : String(e) });
  if (req.parallel) {
    const settled = await Promise.allSettled(Array.from({ length: req.repeat }, () => executeProbe(req, allowed, fetchFn)));
    // Saved after all settle, in copy order, so probe-NNN numbering follows the copy index.
    return settled.map((s) => (s.status === "fulfilled" ? { ok: true, exchange: s.value, saved: saveExchange(artifactDir, s.value) } : fail(s.reason)));
  }
  const out: RepeatOutcome[] = [];
  for (let n = 0; n < req.repeat; n++) {
    try {
      const exchange = await executeProbe(req, allowed, fetchFn);
      out.push({ ok: true, exchange, saved: saveExchange(artifactDir, exchange) });
    } catch (e) {
      out.push(fail(e));
    }
  }
  return out;
}

/** One block per copy (status, timing, body summary, saved path) and a status tally. */
export function formatRepeated(req: ProbeRequest, outcomes: RepeatOutcome[]): string {
  const limit = Math.max(MIN_SUMMARY_CHARS, Math.floor(MAX_PRINTED_BODY_CHARS / outcomes.length));
  const tally = new Map<string, number>();
  const blocks = outcomes.map((o, idx) => {
    const head = `[${idx + 1}/${outcomes.length}]`;
    if (!o.ok) {
      tally.set("failed", (tally.get("failed") ?? 0) + 1);
      return `${head} failed: ${o.error}`;
    }
    const r = o.exchange.response;
    tally.set(String(r.status), (tally.get(String(r.status)) ?? 0) + 1);
    const body = r.body.length > limit ? `${r.body.slice(0, limit)} [... ${r.body.length} chars, full body in ${o.saved}]` : r.body;
    return [
      `${head} status: ${r.status} ${r.statusText} (${o.exchange.durationMs}ms)`,
      ...o.exchange.redirects.map((rd) => `  redirect: ${rd}`),
      `  body: ${body}`,
      `  saved: ${o.saved}`,
    ].join("\n");
  });
  return [
    `${req.method} ${req.url.toString()} x${req.repeat} ${req.parallel ? "in parallel" : "sequentially"}`,
    ...blocks,
    `statuses: ${[...tally].map(([s, n]) => `${s} x${n}`).join(", ")}`,
  ].join("\n");
}
