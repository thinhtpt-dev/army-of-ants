/**
 * Fetches a PR diff. GitHub refuses `gh pr diff` for very large PRs (HTTP 406,
 * code `too_large`, "diff exceeded the maximum number of lines"), and a huge diff
 * can exceed the output cap; both fall back to per-file patches from the REST
 * files endpoint, which pages and omits patches GitHub considers too big.
 */
import { z } from "zod";
import { OUTPUT_LIMIT_ERROR, runGh } from "./gh-cli.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

const PrFileSchema = z.object({
  filename: z.string(),
  status: z.string(),
  previous_filename: z.string().nullable().optional(),
  patch: z.string().nullable().optional(),
});
export type PrFile = z.infer<typeof PrFileSchema>;

const TOO_LARGE = /HTTP 406|too_large|diff exceeded|exceeded the maximum number/i;

/** True when the error means "diff too big to fetch whole", i.e. the per-file fallback applies. */
export function isDiffTooLargeError(message: string): boolean {
  return TOO_LARGE.test(message) || message.includes(OUTPUT_LIMIT_ERROR);
}

/** Rebuilds a unified diff from per-file patches; files without a patch get a placeholder note. */
export function assembleDiffFromFiles(files: PrFile[]): string {
  return files
    .map((f) => {
      const from = f.previous_filename ?? f.filename;
      const head = [`diff --git a/${from} b/${f.filename}`];
      if (f.status === "added") head.push("--- /dev/null", `+++ b/${f.filename}`);
      else if (f.status === "removed") head.push(`--- a/${from}`, "+++ /dev/null");
      else head.push(`--- a/${from}`, `+++ b/${f.filename}`);
      const body = f.patch ? f.patch : `[army-of-ants: no patch available for this file (${f.status}; binary or too large)]`;
      return `${head.join("\n")}\n${body}\n`;
    })
    .join("");
}

export function parsePrFileLines(out: string): PrFile[] {
  const files: PrFile[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const parsed = PrFileSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`Unexpected PR files entry: ${parsed.error.message}`);
    files.push(parsed.data);
  }
  return files;
}

export type GhRunner = typeof runGh;

export async function getPrDiffWithFallback(ref: PrRef, gh: GhRunner = runGh, log: (m: string) => void = () => undefined): Promise<string> {
  try {
    return await gh(["pr", "diff", String(ref.number), "-R", repoSlug(ref)], { timeoutMs: 300_000 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!isDiffTooLargeError(msg)) throw e;
    log(`[aoa] full PR diff unavailable (${msg.split("\n")[0].slice(0, 160)}); assembling it from per-file patches`);
  }
  const out = await gh(
    ["api", "--paginate", `repos/${repoSlug(ref)}/pulls/${ref.number}/files?per_page=100`, "--jq", ".[] | {filename, status, previous_filename, patch}"],
    { timeoutMs: 300_000 },
  );
  return assembleDiffFromFiles(parsePrFileLines(out));
}
