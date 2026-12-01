/** Idempotent label management for predicted-bug issues. */
import { BUG_TYPES, LABELS } from "../types.js";
import { runGh, runGhJson } from "./gh-cli.js";
import { repoSlug, type PrRef } from "./pr-ref.js";

interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

/** Every label army-of-ants may apply; colours only matter on first creation. */
export const MANAGED_LABELS: LabelSpec[] = [
  { name: LABELS.root, color: "5319e7", description: "Managed by army-of-ants (bug-first)" },
  { name: LABELS.predicted, color: "fbca04", description: "Predicted bug, not yet verified" },
  { name: LABELS.confirmed, color: "d73a4a", description: "Reproduced on the deployed service" },
  { name: LABELS.notReproduced, color: "0e8a16", description: "Repro steps ran; bug not observed" },
  { name: LABELS.needsHuman, color: "c5def5", description: "Verification inconclusive; needs a human" },
  ...BUG_TYPES.map((t) => ({ name: LABELS.type(t), color: "bfdadc", description: `Bug category: ${t}` })),
];

/** Creates only the missing labels; existing labels (and their user-chosen colours) are left alone. */
export async function ensureLabels(ref: PrRef): Promise<void> {
  const existing = await runGhJson<Array<{ name: string }>>([
    "label", "list", "-R", repoSlug(ref), "--json", "name", "--limit", "1000",
  ]);
  const have = new Set(existing.map((l) => l.name.toLowerCase()));
  for (const l of MANAGED_LABELS) {
    if (have.has(l.name.toLowerCase())) continue;
    try {
      await runGh(["label", "create", l.name, "-R", repoSlug(ref), "--color", l.color, "--description", l.description]);
    } catch (e) {
      // A concurrent run may have created it between list and create; that is success.
      if (!/already exists/i.test(String(e))) throw e;
    }
  }
}

/** Adds and removes labels on an issue in one gh call. */
export async function editIssueLabels(ref: PrRef, issue: number, add: string[], remove: string[]): Promise<void> {
  if (!add.length && !remove.length) return;
  const args = ["issue", "edit", String(issue), "-R", repoSlug(ref)];
  if (add.length) args.push("--add-label", add.join(","));
  if (remove.length) args.push("--remove-label", remove.join(","));
  await runGh(args);
}
