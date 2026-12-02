/**
 * Fixed guidance and context sections of the predict prompt: the hidden-bug classes the
 * predictor should hunt for, repro conventions for concurrency and staleness, and the
 * rendering of consumer snippets and past incidents. Pure.
 */
import type { KbHit } from "../types.js";
import type { ConsumerSnippet } from "./predict-consumer-scan.js";

/** Per-hit text cap keeps KB-derived sections bounded even with large chunks. */
export const MAX_HIT_CHARS = 1_500;

export const HIDDEN_BUG_CLASSES = `- **Contract drift in consumers this PR did not touch**: a changed route, field, enum, status code, header or event payload still read the old way elsewhere. Look at "Consumers of changed code outside this PR", then Grep the KB for the changed names.
- **Concurrency and interleaving across requests**: an \`await\` (DB read, remote call) between a check and the write that depends on it, read-modify-write without a lock or unique constraint, double submit. Look for check-then-act spanning an await in the diff, and whether the store enforces the invariant.
- **Caching, staleness and missing invalidation**: the PR writes data that a cache, memo, CDN, materialised view or another service's copy also serves. Look for readers of the same key or table outside the diff and whether anything invalidates them.
- **Retries and idempotency**: a retried request, redelivered message or webhook replay that charges, creates or sends twice. Look for client retry policies, queue consumers and idempotency keys around the changed handler.
- **Boundary data that depends on real seed data, config or docs**: limits, enums, feature flags, currencies, time zones or ids whose real values live in seed files, config or specs in the KB. Check those values against the new code paths.
- **Repeats of past incidents**: the change reintroduces or bypasses the fix for a bug in "Past incidents". Cite the incident file.
- **Cross-service timing**: ordering between services (event before row commit, read-your-write across services, timeouts shorter than the callee's work). Look at the integration context and the consumers of changed calls.`;

export const REPRO_GUIDANCE = `- kind "http": \`target\` is the path relative to that service's deployedUrl (e.g. "/api/orders?limit=0"); \`action\` states method, headers and exact body (e.g. \`POST {"qty":0}\`).
- kind "browser": \`target\` is the page route; \`action\` lists concrete UI actions (what to click/type, with values).
- Concurrency: an http step's \`action\` may read \`PARALLEL xN <METHOD> <body>\` (e.g. \`PARALLEL x10 POST {"couponId":"WELCOME"}\`) meaning N identical requests sent at the same time; \`expectBug\` names the tell-tale outcome (e.g. "more than one 201", "stock goes negative").
- Time or cache: write a multi-step sequence (write, then read; or read, change, read again) and put the observation that shows staleness in the later step's \`expectBug\`, including any wait between steps.
- \`expectBug\` describes the observable buggy result (status code, response field, UI text, timing threshold).`;

/** Hit headers use the KB-rooted path search returns (`<source>/<path in source>`), the form the evidence check resolves. */
export function renderKbHits(hits: KbHit[], empty: string): string {
  if (!hits.length) return empty;
  return hits
    .map((h) => `#### ${h.file}:${h.startLine}-${h.endLine} (score ${h.score.toFixed(3)})\n${h.text.slice(0, MAX_HIT_CHARS)}`)
    .join("\n\n");
}

export function renderConsumers(snippets: ConsumerSnippet[]): string {
  if (!snippets.length) return "_No mentions of the changed identifiers, routes or fields were found in KB files outside this PR._";
  return snippets
    .map((s) => `#### ${s.file}:${s.startLine}-${s.endLine} (mentions ${s.terms.map((t) => `\`${t}\``).join(", ")})\n\`\`\`\`\n${s.text}\n\`\`\`\``)
    .join("\n\n");
}
