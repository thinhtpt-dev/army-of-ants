/** Human-facing text: dry-run bug listing, verdict table, and the verification issue comment. */
import type { PredictedBug, Verification } from "../types.js";

/** Readable multi-line listing used by `aoa predict --dry-run`. */
export function formatBugsText(bugs: PredictedBug[]): string {
  if (!bugs.length) return "🐜 army-of-ants — no bugs predicted.\n";
  const blocks = bugs.map((b, i) => {
    const steps = b.repro.map((s, j) => `     ${j + 1}. [${s.kind}] ${s.service} ${s.target} — ${s.action}\n        bug: ${s.expectBug}`);
    return [
      `${i + 1}. [${b.type}] (${b.severity}) ${b.service}: ${b.title}`,
      `   why: ${b.rationale}`,
      ...(b.hiddenness ? [`   hiddenness: ${b.hiddenness}${b.whyHidden ? ` — ${b.whyHidden}` : ""}`] : []),
      `   evidence: ${b.evidence.join(", ")}`,
      "   repro:",
      ...steps,
      `   expected: ${b.expected}`,
    ].join("\n");
  });
  return `🐜 army-of-ants — ${bugs.length} predicted bug${bugs.length === 1 ? "" : "s"}\n\n${blocks.join("\n\n")}\n`;
}

export interface VerdictRow {
  issue: number;
  bug: PredictedBug;
  verification: Verification;
}

/** Fixed-width table for stdout; titles are clipped so rows stay on one line. */
export function formatVerdictTable(rows: VerdictRow[]): string {
  const header = ["issue", "verdict", "type", "service", "title"];
  const data = rows.map((r) => [`#${r.issue}`, r.verification.verdict, r.bug.type, r.bug.service, clip(r.bug.title, 70)]);
  const widths = header.map((h, c) => Math.max(h.length, ...data.map((row) => row[c]!.length)));
  const line = (cells: string[]) => cells.map((v, c) => v.padEnd(widths[c]!)).join("  ").trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...data.map(line)].join("\n") + "\n";
}

const VERDICT_HEADLINE: Record<Verification["verdict"], string> = {
  reproduced: "🔴 **Bug confirmed** on the deployed service.",
  "not-reproduced": "🟢 **Not reproduced** — the repro steps ran and the expected behaviour was observed. Closing.",
  inconclusive: "🟡 **Inconclusive** — the verifier could not reach a reliable verdict; a human should check.",
};

/** Hidden marker of the verdict comment; re-runs edit aoa's own marked comment instead of posting another. */
export const VERIFICATION_MARKER = "<!-- aoa:verification -->";

/** Issue comment posted by `aoa verify`. Artifact paths are local to the machine that ran verify. */
export function renderVerificationComment(v: Verification, artifactDir: string): string {
  const obs = v.observations.length ? v.observations.map((o, i) => `${i + 1}. ${o}`).join("\n") : "_none recorded_";
  const arts = v.artifacts.length ? v.artifacts.map((a) => `- \`${a}\``).join("\n") : "_none_";
  return [
    VERIFICATION_MARKER,
    VERDICT_HEADLINE[v.verdict],
    "",
    `**Summary:** ${v.summary}`,
    "",
    "<details><summary>Observations</summary>",
    "",
    obs,
    "",
    "</details>",
    "",
    `**Artifacts** (on the verifier host, under \`${artifactDir}\`):`,
    arts,
  ].join("\n");
}

function clip(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
