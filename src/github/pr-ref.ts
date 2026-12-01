/** Parses user-supplied PR references into owner/repo/number. */

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

const URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const SHORT_RE = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;

/** Accepts `https://github.com/o/r/pull/12[/files...]` or `o/r#12`. Throws on anything else. */
export function parsePrRef(input: string): PrRef {
  const s = input.trim();
  const m = URL_RE.exec(s) ?? SHORT_RE.exec(s);
  if (!m) throw new Error(`Invalid PR reference "${input}". Use a GitHub PR URL or owner/repo#number.`);
  const number = Number(m[3]);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid PR number in "${input}"`);
  return { owner: m[1]!, repo: m[2]!.replace(/\.git$/, ""), number };
}

/** `owner/repo` slug used with `gh -R`. */
export const repoSlug = (r: PrRef): string => `${r.owner}/${r.repo}`;

export const formatPrRef = (r: PrRef): string => `${r.owner}/${r.repo}#${r.number}`;
