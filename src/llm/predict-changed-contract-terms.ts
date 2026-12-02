/**
 * Search terms for finding consumers of a PR's changed contracts: changed identifiers,
 * the static part of changed HTTP routes, and object/response field names that the diff
 * adds on one side only (renamed, removed or new fields). Pure.
 */
import { extractChangedIdentifiers } from "./predict-kb-context.js";

export interface ContractTerm {
  term: string;
  /** "word" terms match on identifier boundaries; "route" terms match as plain substrings. */
  kind: "word" | "route";
}

/** `name:` / `"name":` property keys, but not `::`, URLs or `case x:` labels. */
const FIELD_KEY = /(?:^|[\s{,(])["']?([A-Za-z_][\w]{2,})["']?\??\s*:(?![:/])/g;
const NOT_FIELD_LINE = /^\s*(?:case\b|default\s*:|\/\/|#|\*)/;
/** Keys so common in any object literal that a text scan for them is noise. */
const GENERIC_FIELDS = new Set([
  "type", "name", "data", "value", "values", "label", "title", "message", "error", "errors", "status", "result",
  "items", "children", "className", "style", "key", "props", "default", "description", "options", "config", "params",
  "headers", "body", "method", "path", "url", "text", "content", "true", "false", "string", "number", "boolean",
]);
const MAX_FIELDS = 20;
const MAX_TERMS = 40;
const MIN_WORD_LENGTH = 4;
const MIN_ROUTE_LENGTH = 5;

/** Field keys present on only one side (added vs removed lines) of a file's diff. */
export function extractChangedFieldNames(diff: string): string[] {
  const out = new Set<string>();
  for (const fileDiff of diff.split(/^diff --git /m)) {
    const added = new Set<string>();
    const removed = new Set<string>();
    for (const line of fileDiff.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      const side = line.startsWith("+") ? added : line.startsWith("-") ? removed : null;
      const text = line.slice(1);
      if (!side || NOT_FIELD_LINE.test(text)) continue;
      for (const m of text.matchAll(FIELD_KEY)) if (!GENERIC_FIELDS.has(m[1]!)) side.add(m[1]!);
    }
    for (const k of [...removed, ...added]) {
      if (added.has(k) !== removed.has(k)) out.add(k);
      if (out.size >= MAX_FIELDS) return [...out];
    }
  }
  return [...out];
}

/** "/api/orders/:id/items" -> "/api/orders": the part a consumer spells literally. */
export function routeStaticPrefix(route: string): string {
  const cut = route.search(/[:{$<*]/);
  return (cut === -1 ? route : route.slice(0, cut)).replace(/\/+$/, "");
}

export function contractTermsFromDiff(diff: string): ContractTerm[] {
  const terms = new Map<string, ContractTerm>();
  for (const id of [...extractChangedIdentifiers(diff), ...extractChangedFieldNames(diff)]) {
    // Decorator routes may lack the leading "/" ("orders/:id"); a prefix without any "/" is too generic to scan for.
    const route = id.includes("/");
    const term = route ? routeStaticPrefix(id) : id;
    const ok = route ? term.length >= MIN_ROUTE_LENGTH && term.includes("/") && /[A-Za-z]/.test(term) : term.length >= MIN_WORD_LENGTH;
    if (ok && !terms.has(term)) terms.set(term, { term, kind: route ? "route" : "word" });
    if (terms.size >= MAX_TERMS) break;
  }
  return [...terms.values()];
}
