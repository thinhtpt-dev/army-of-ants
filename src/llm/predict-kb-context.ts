/**
 * Turns a PR into KB search queries (title/body, changed paths, changed
 * identifiers) and merges the resulting hits. Pure except for `gatherKbHits`,
 * which calls the injected search function.
 */
import type { KbHit, KbSource } from "../types.js";

/** Patterns for names worth searching the KB for: functions, classes, handlers and HTTP routes. */
const IDENTIFIER_PATTERNS: RegExp[] = [
  /\bfunction\s+([A-Za-z_$][\w$]{2,})/g,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]{2,})\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g,
  /\bclass\s+([A-Z][\w$]{2,})/g,
  /\b(?:def|func|fn)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w{2,})/g,
  /\.(?:get|post|put|patch|delete)\(\s*["'`](\/[^"'`\s]*)["'`]/g,
  /["'`](\/api\/[^"'`\s]*)["'`]/g,
  // Decorator routes (NestJS, Spring-style annotations) and route tables (`path: "/x"`).
  /@(?:Get|Post|Put|Patch|Delete|RequestMapping|GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping)\(\s*["'`](\/?[^"'`\s]+)["'`]/g,
  /\b(?:path|route|url)\s*[:=]\s*["'`](\/[^"'`\s]+)["'`]/g,
];

const MAX_IDENTIFIERS = 30;

/** Extracts identifiers from changed lines and hunk headers of a unified diff. */
export function extractChangedIdentifiers(diff: string): string[] {
  const found = new Set<string>();
  for (const line of diff.split("\n")) {
    const isChange = (line.startsWith("+") || line.startsWith("-")) && !line.startsWith("+++") && !line.startsWith("---");
    const hunkContext = line.startsWith("@@") ? line.replace(/^@@[^@]*@@/, "") : null;
    const text = isChange ? line.slice(1) : hunkContext;
    if (!text) continue;
    for (const re of IDENTIFIER_PATTERNS) {
      for (const m of text.matchAll(re)) {
        if (m[1]) found.add(m[1]);
        if (found.size >= MAX_IDENTIFIERS) return [...found];
      }
    }
  }
  return [...found];
}

export interface PrQueryInput {
  title: string;
  body: string;
  files: string[];
  identifiers: string[];
}

const MAX_QUERIES = 12;

/** Builds a bounded, de-duplicated list of natural-language and keyword queries. */
export function buildKbQueries(pr: PrQueryInput): string[] {
  const queries: string[] = [];
  const body = pr.body.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
  queries.push(body ? `${pr.title}. ${body}` : pr.title);
  // Group paths so each query stays short enough for embedding models.
  const paths = pr.files.slice(0, 40);
  for (let i = 0; i < paths.length; i += 8) queries.push(paths.slice(i, i + 8).join(" "));
  for (let i = 0; i < pr.identifiers.length; i += 6) queries.push(pr.identifiers.slice(i, i + 6).join(" "));
  return [...new Set(queries.map((q) => q.trim()).filter(Boolean))].slice(0, MAX_QUERIES);
}

/** Dedupes hits by location keeping the best score, then sorts best-first and caps the count. */
export function mergeKbHits(hits: KbHit[], limit: number): KbHit[] {
  const best = new Map<string, KbHit>();
  for (const h of hits) {
    const key = `${h.source}:${h.file}:${h.startLine}-${h.endLine}`;
    const prev = best.get(key);
    if (!prev || h.score > prev.score) best.set(key, h);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

export type KbSearchFn = (query: string, k: number) => Promise<KbHit[]>;

/**
 * Runs every query and merges results. A KB failure degrades to "no KB
 * context" with a warning — prediction from the diff alone is still useful.
 */
export async function gatherKbHits(queries: string[], topK: number, search: KbSearchFn, warn: (m: string) => void): Promise<KbHit[]> {
  const all: KbHit[] = [];
  for (const q of queries) {
    try {
      all.push(...(await search(q, topK)));
    } catch (e) {
      // Failures are systemic in practice (missing DB, model load), so stop instead of warning per query.
      warn(`[aoa] KB search unavailable, continuing without KB context: ${(e as Error).message}`);
      break;
    }
  }
  return mergeKbHits(all, topK * 2);
}

/** Names of `issues`-type KB sources: their hits are past incidents (closed bug reports). */
export const issueSourceNames = (sources: KbSource[]): Set<string> =>
  new Set(sources.filter((s) => s.type === "issues").map((s) => s.name));

/** Search depth for the incident pass: search cannot filter by source, so it over-fetches and filters. */
const INCIDENT_OVERFETCH = 4;

/**
 * Past incidents: the general hits that come from issue sources, plus one dedicated search
 * per query whose results are filtered to issue sources. Empty when no issue source exists.
 */
export async function gatherPastIncidents(
  queries: string[],
  generalHits: KbHit[],
  issueSources: Set<string>,
  topK: number,
  search: KbSearchFn,
  warn: (m: string) => void,
): Promise<KbHit[]> {
  if (!issueSources.size) return [];
  const all = generalHits.filter((h) => issueSources.has(h.source));
  for (const q of queries) {
    try {
      all.push(...(await search(q, topK * INCIDENT_OVERFETCH)).filter((h) => issueSources.has(h.source)));
    } catch (e) {
      warn(`[aoa] past-incident search unavailable, continuing without it: ${(e as Error).message}`);
      break;
    }
  }
  return mergeKbHits(all, topK);
}
