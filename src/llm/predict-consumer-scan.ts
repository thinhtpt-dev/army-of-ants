/**
 * Finds consumers of a PR's changed contracts in the mirrored KB with a plain text scan
 * (no index): code, specs and docs outside the PR that mention a changed identifier,
 * route or field. These are where contract drift hides, since the PR did not touch them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { walkIndexableFiles } from "../kb/kb-file-filter.js";
import { sameTrailingPath, sourcesMirroringRepo, sourcesOfUnknownRepo } from "../kb/kb-source-repo.js";
import type { KbSource } from "../types.js";
import type { ContractTerm } from "./predict-changed-contract-terms.js";

export interface ConsumerSnippet {
  /** Path relative to kbDir (`<source>/<path in source>`). */
  file: string;
  startLine: number;
  endLine: number;
  /** Changed terms this snippet mentions. */
  terms: string[];
  /** Numbered lines, `42| code`. */
  text: string;
}

export interface ConsumerScanInput {
  kbDir: string;
  sources: KbSource[];
  /** owner/name of the PR's repo: only sources mirroring it hold the changed files. */
  prRepo: string;
  /** The PR's changed files, relative to its repo root. */
  changedFiles: string[];
  terms: ContractTerm[];
}

export const MAX_CONSUMER_SNIPPETS = 15;
export const MAX_CONSUMER_CHARS = 8 * 1024;
const CONTEXT_LINES = 4;
const MAX_LINE_CHARS = 300;
/** Bounds memory and keeps one very common term from crowding out the rest. */
const MAX_MATCHES_PER_TERM = 30;
const MAX_FILES_SCANNED = 20_000;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const termRegex = (t: ContractTerm): string => (t.kind === "route" ? escapeRe(t.term) : `(?<![\\w$])${escapeRe(t.term)}(?![\\w$])`);

interface Match { file: string; lines: string[]; line: number; term: string }

/** Scans non-issue KB sources; issue sources feed the past-incidents section instead. */
export function scanConsumers(i: ConsumerScanInput): ConsumerSnippet[] {
  if (!i.terms.length || !existsSync(i.kbDir)) return [];
  const changed = new Set(i.changedFiles.map((f) => f.replace(/^\.?\/+/, "")));
  const prSources = sourcesMirroringRepo(i.sources, i.prRepo);
  const unknownRepo = sourcesOfUnknownRepo(i.sources);
  /**
   * The PR's own (pre-change) files are not consumers. They live in the PR repo's mirror at
   * the same path, or, fail-closed, anywhere in a local source of unknown repo that ends
   * with a changed path (a checkout or a sub-folder such as docs/).
   */
  const isPrFile = (source: string, rel: string): boolean =>
    (prSources.has(source) && changed.has(rel)) || (unknownRepo.has(source) && [...changed].some((c) => sameTrailingPath(rel, c)));
  const any = new RegExp(i.terms.map(termRegex).join("|"));
  const perTerm = i.terms.map((t) => ({ term: t.term, re: new RegExp(termRegex(t)), matches: [] as Match[] }));
  let scanned = 0;
  for (const source of i.sources) {
    if (source.type === "issues" || scanned >= MAX_FILES_SCANNED) continue;
    const root = join(i.kbDir, source.name);
    if (!existsSync(root)) continue;
    // Same file selection as the indexer, so the scan sees what the KB search sees.
    for (const rel of walkIndexableFiles(root, source.include).files) {
      if (++scanned > MAX_FILES_SCANNED) break;
      // The same path in a source of another known repo is a consumer, so it is kept.
      if (isPrFile(source.name, rel)) continue;
      let content: string;
      try {
        content = readFileSync(join(root, rel), "utf8");
      } catch {
        continue; // vanished or unreadable mid-scan: not a consumer we can show
      }
      if (!any.test(content)) continue;
      const lines = content.split("\n");
      const file = `${source.name}/${rel}`;
      lines.forEach((text, idx) => {
        for (const t of perTerm) if (t.matches.length < MAX_MATCHES_PER_TERM && t.re.test(text)) t.matches.push({ file, lines, line: idx, term: t.term });
      });
    }
  }
  return pickSnippets(perTerm.map((t) => t.matches));
}

/** Round-robin across terms so every changed name gets a consumer before any gets a second. */
function pickSnippets(byTerm: Match[][]): ConsumerSnippet[] {
  const picked: Array<{ file: string; lines: string[]; start: number; end: number; terms: Set<string> }> = [];
  let chars = 0;
  for (let round = 0; byTerm.some((m) => m.length > round); round++) {
    for (const matches of byTerm) {
      const m = matches[round];
      if (!m) continue;
      const start = Math.max(0, m.line - CONTEXT_LINES);
      const end = Math.min(m.lines.length - 1, m.line + CONTEXT_LINES);
      const near = picked.find((p) => p.file === m.file && start <= p.end + 1 && end >= p.start - 1);
      if (near) {
        near.terms.add(m.term);
        continue; // already shown (or adjacent): do not grow snippets past their window
      }
      const size = render(m.lines, start, end).length + m.file.length + 40;
      if (picked.length >= MAX_CONSUMER_SNIPPETS || chars + size > MAX_CONSUMER_CHARS) return finish(picked);
      chars += size;
      picked.push({ file: m.file, lines: m.lines, start, end, terms: new Set([m.term]) });
    }
  }
  return finish(picked);
}

function render(lines: string[], start: number, end: number): string {
  return lines.slice(start, end + 1).map((l, k) => `${start + k + 1}| ${l.slice(0, MAX_LINE_CHARS)}`).join("\n");
}

function finish(picked: Array<{ file: string; lines: string[]; start: number; end: number; terms: Set<string> }>): ConsumerSnippet[] {
  return picked.map((p) => ({ file: p.file, startLine: p.start + 1, endLine: p.end + 1, terms: [...p.terms], text: render(p.lines, p.start, p.end) }));
}
