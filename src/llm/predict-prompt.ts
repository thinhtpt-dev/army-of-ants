/** Builds the bug-prediction prompt. Kept pure so it can be inspected and tested without Claude. */
import type { KbHit, Service } from "../types.js";
import type { ServiceMapping } from "../github/pr-service-mapping.js";
import type { ConsumerSnippet } from "./predict-consumer-scan.js";
import { HIDDEN_BUG_CLASSES, renderConsumers, renderKbHits, REPRO_GUIDANCE } from "./predict-prompt-sections.js";

export interface PredictPromptInput {
  prSlug: string;
  title: string;
  body: string;
  baseRef: string;
  headRef: string;
  files: string[];
  diff: string;
  mapping: ServiceMapping;
  /** General KB hits (issue-source hits go to `incidents`). */
  hits: KbHit[];
  /** KB files outside this PR that mention changed identifiers, routes or fields. */
  consumers: ConsumerSnippet[];
  /** Hits from `issues` KB sources: closed bug reports. */
  incidents: KbHit[];
  /** Issues already filed for this PR by earlier runs. */
  existing: { number: number; title: string; state: string }[];
  maxBugs: number;
  kbDir: string;
}

function describeService(s: Service): string {
  const parts = [`- **${s.name}** — deployedUrl: ${s.deployedUrl}`];
  if (s.repo) parts.push(`repo: ${s.repo}${s.path ? ` (path ${s.path})` : ""}`);
  if (s.integratesWith.length) parts.push(`integratesWith: ${s.integratesWith.join(", ")}`);
  if (s.description) parts.push(`— ${s.description}`);
  return parts.join("; ");
}

export function buildPredictPrompt(i: PredictPromptInput): string {
  const hits = renderKbHits(i.hits, "_No KB hits (KB empty or unavailable). Rely on the diff, and on the KB directory if present._");
  const incidents = renderKbHits(i.incidents, "_No past incidents matched (no `issues` KB source, or nothing relevant)._");
  const serviceNames = [...i.mapping.touched, ...i.mapping.integration].map((s) => s.name).join(", ");

  return `You are a senior QA engineer practising "bug-first" review. Predict concrete bugs this pull request is likely to introduce or expose, BEFORE it ships. Each bug will become a GitHub issue, and after deploy an agent will execute your repro steps against the deployed services to confirm or refute it — so precision matters more than recall.

A code-review agent has already reviewed this diff, so defects visible in the diff alone (a wrong condition, a typo, a missing null check on a changed line) add little. Your value is bugs that need context beyond the diff: where the changed lines meet code, data, history or services the PR did not touch.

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
The full KB mirror is readable at ${i.kbDir} (use Read/Grep/Glob to follow up on contracts, API specs, seed data, config, past bugs and consumers of changed code).
${hits}

## Consumers of changed code outside this PR
KB files the PR did not change that mention a changed identifier, route or field (plain text match, so some may be unrelated). Read further around them when a contract may have drifted.
${renderConsumers(i.consumers)}

## Past incidents
Closed bug reports from the KB that look related. A change that reintroduces one, or bypasses its fix, is a strong bug.
${incidents}

## Already filed for this PR
${i.existing.length ? i.existing.map((e) => `- #${e.number} (${e.state}) ${e.title}`).join("\n") + "\nIf a bug you find is the same defect as one of these, set \`existingIssue\` to that number (keep reporting it so it stays current). Never report two bugs for the same issue. Leave \`existingIssue\` unset for new bugs." : "- none"}

## Diff
<diff>
${i.diff}
</diff>

## Task
Find at most ${i.maxBugs} concrete bugs. Prefer these classes, which a diff-only review misses:
${HIDDEN_BUG_CLASSES}

Classify each bug with \`type\`:
- **ui-ux**: broken flows, wrong states/messages, accessibility or layout regressions visible to users.
- **performance**: N+1 queries, unbounded loops/payloads, missing pagination/caching, blocking calls on hot paths.
- **gap**: missing validation, error handling, auth checks, migrations, invalidation, or a requirement the change forgot.
- **edge-case**: boundary values, concurrent requests, retries, stale reads, time zones, partial failures.

Rules:
- Every bug must be grounded in this diff. Cite evidence as \`path/to/file.ext:LINE\` from the diff (new-file line numbers) or a KB file path relative to the KB mirror, with a line when you have one. No generic advice, no style nits, no "consider adding tests", no speculation you cannot tie to a line.
- Set \`hiddenness\` on every bug:
  - "needs-context": seeing the bug requires something outside the diff. \`evidence\` MUST include at least one file outside the PR's changed files (a consumer, spec, seed/config file, past incident or other service), cited as its path relative to the KB mirror with a line, e.g. \`<source>/src/api/orders.ts:12\`, one path per entry. Only citations that resolve to a real KB file count; free text does not. A "needs-context" bug without one is downgraded to "diff-visible".
  - "diff-visible": a reviewer reading only the diff could spot it. Only a few of these are kept, so report one only when it is severe.
- Set \`whyHidden\` on every bug: one or two sentences on why a reviewer reading only the diff would miss it (for "diff-visible", say what makes it easy to overlook, or "visible in the diff").
- \`service\` must be one of: ${serviceNames}.
- Write repro steps that an agent can execute against the deployed service without reading the code:
${REPRO_GUIDANCE}
- \`expected\` states the correct behaviour that would prove the bug absent.
- Severity reflects user/business impact if the bug is real.
- If you find no well-evidenced bugs, return an empty list. Fewer, solid bugs beat many weak ones.

Return only the structured result.`;
}
