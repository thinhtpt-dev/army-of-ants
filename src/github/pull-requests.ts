/** Reads PR metadata and diffs through gh. */
import { z } from "zod";
import { runGh, runGhJson } from "./gh-cli.js";
import { getPrDiffWithFallback } from "./pr-diff-with-file-patch-fallback.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

/** Validates gh's JSON at the boundary so a gh schema change fails loudly, not deep in predict. */
const PrMetaSchema = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string(),
  body: z.string().nullable().transform((b) => b ?? ""),
  state: z.string(),
  mergedAt: z.string().nullable().optional().transform((m) => m ?? null),
  headRefName: z.string(),
  baseRefName: z.string(),
  files: z
    .array(z.object({ path: z.string(), additions: z.number().default(0), deletions: z.number().default(0) }))
    .default([]),
});
export type PrMeta = z.infer<typeof PrMetaSchema>;

const PR_FIELDS = "number,url,title,body,state,mergedAt,headRefName,baseRefName,files";

export async function getPrMeta(ref: PrRef): Promise<PrMeta> {
  const raw = await runGhJson<unknown>(["pr", "view", String(ref.number), "-R", repoSlug(ref), "--json", PR_FIELDS]);
  const parsed = PrMetaSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Unexpected gh pr view output: ${parsed.error.message}`);
  return parsed.data;
}

/** Whole PR diff; very large PRs fall back to per-file patches (see pr-diff-with-file-patch-fallback). */
export async function getPrDiff(ref: PrRef): Promise<string> {
  return getPrDiffWithFallback(ref, runGh, (m) => process.stderr.write(`${m}\n`));
}

export const isMerged = (m: PrMeta): boolean => m.state.toUpperCase() === "MERGED" || m.mergedAt !== null;

/** Diffs beyond this size are truncated before prompting so the LLM context stays bounded. */
export const MAX_DIFF_CHARS = 150_000;

export function truncateDiff(diff: string, max = MAX_DIFF_CHARS): { diff: string; truncated: boolean } {
  if (diff.length <= max) return { diff, truncated: false };
  const cut = diff.lastIndexOf("\n", max);
  const head = diff.slice(0, cut > 0 ? cut : max);
  return {
    diff: `${head}\n\n[... diff truncated by army-of-ants: showed ${head.length} of ${diff.length} chars; read remaining changes from the file list ...]\n`,
    truncated: true,
  };
}
