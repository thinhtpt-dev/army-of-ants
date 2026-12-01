/** Builds the bug-prediction prompt. Kept pure so it can be inspected and tested without Claude. */
import type { KbHit, Service } from "../types.js";
import type { ServiceMapping } from "../github/pr-service-mapping.js";

export interface PredictPromptInput {
  prSlug: string;
  title: string;
  body: string;
  baseRef: string;
  headRef: string;
  files: string[];
  diff: string;
  mapping: ServiceMapping;
  hits: KbHit[];
  /** Issues already filed for this PR by earlier runs. */
  existing: { number: number; title: string; state: string }[];
  maxBugs: number;
  kbDir: string;
}

/** Per-hit text cap keeps the KB section bounded even with large chunks. */
const MAX_HIT_CHARS = 1_500;

function describeService(s: Service): string {
  const parts = [`- **${s.name}** — deployedUrl: ${s.deployedUrl}`];
  if (s.repo) parts.push(`repo: ${s.repo}${s.path ? ` (path ${s.path})` : ""}`);
  if (s.integratesWith.length) parts.push(`integratesWith: ${s.integratesWith.join(", ")}`);
  if (s.description) parts.push(`— ${s.description}`);
  return parts.join("; ");
}

export function buildPredictPrompt(i: PredictPromptInput): string {
  const hits = i.hits.length
    ? i.hits
        .map((h) => `#### ${h.file}:${h.startLine}-${h.endLine} (source ${h.source}, score ${h.score.toFixed(3)})\n${h.text.slice(0, MAX_HIT_CHARS)}`)
        .join("\n\n")
    : "_No KB hits (KB empty or unavailable). Rely on the diff, and on the KB directory if present._";
  const serviceNames = [...i.mapping.touched, ...i.mapping.integration].map((s) => s.name).join(", ");

  return `You are a senior QA engineer practising "bug-first" review. Predict concrete bugs this pull request is likely to introduce or expose, BEFORE it ships. Each bug will become a GitHub issue, and after deploy an agent will execute your repro steps against the deployed services to confirm or refute it — so precision matters more than recall.

## Services
Touched by this PR${i.mapping.fallback ? " (no file matched a service path; attributed by repo)" : ""}:
${i.mapping.touched.map(describeService).join("\n")}

Integration context (services that call or are called by the touched ones):
${i.mapping.integration.length ? i.mapping.integration.map(describeService).join("\n") : "- none configured"}

## Pull request ${i.prSlug}
Title: ${i.title}
Branch: ${i.headRef} -> ${i.baseRef}
Description:
${i.body.trim() || "(empty)"}

Changed files (${i.files.length}):
${i.files.map((f) => `- ${f}`).join("\n")}

## Knowledge base hits
The full KB mirror is readable at ${i.kbDir} (use Read/Grep/Glob to follow up on contracts, API specs, past bugs, consumers of changed endpoints).
${hits}

## Already filed for this PR
${i.existing.length ? i.existing.map((e) => `- #${e.number} (${e.state}) ${e.title}`).join("\n") + "\nIf a bug you find is the same defect as one of these, set \`existingIssue\` to that number (keep reporting it so it stays current). Never report two bugs for the same issue. Leave \`existingIssue\` unset for new bugs." : "- none"}

## Diff
<diff>
${i.diff}
</diff>

## Task
Find at most ${i.maxBugs} concrete bugs in these categories:
- **ui-ux**: broken flows, wrong states/messages, accessibility or layout regressions visible to users.
- **performance**: N+1 queries, unbounded loops/payloads, missing pagination/caching, blocking calls on hot paths.
- **gap**: missing validation, error handling, auth checks, migrations, or a requirement the change forgot.
- **edge-case**: empty/zero/negative/huge/unicode/concurrent inputs, time zones, retries, partial failures.

Give extra weight to **cross-service contracts**: changed request/response shapes, status codes, field names, enums, auth headers or event payloads that a service in the integration context still relies on. Use the KB to check what consumers expect.

Rules:
- Every bug must be grounded in this diff. Cite evidence as \`path/to/file.ext:LINE\` from the diff (new-file line numbers) or a KB file path. No generic advice, no style nits, no "consider adding tests", no speculation you cannot tie to a line.
- \`service\` must be one of: ${serviceNames}.
- Write repro steps that an agent can execute against the deployed service without reading the code:
  - kind "http": \`target\` is the path relative to that service's deployedUrl (e.g. "/api/orders?limit=0"); \`action\` states method, headers and exact body (e.g. \`POST {"qty":0}\`).
  - kind "browser": \`target\` is the page route; \`action\` lists concrete UI actions (what to click/type, with values).
  - \`expectBug\` describes the observable buggy result (status code, response field, UI text, timing threshold).
- \`expected\` states the correct behaviour that would prove the bug absent.
- Severity reflects user/business impact if the bug is real.
- If you find no well-evidenced bugs, return an empty list. Fewer, solid bugs beat many weak ones.

Return only the structured result.`;
}
