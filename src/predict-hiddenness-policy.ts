/**
 * Post-processing that favours bugs a diff-only code review would miss. A
 * `needs-context` claim must cite evidence that resolves outside the PR's changed files,
 * those bugs are ordered first, and only a few `diff-visible` bugs are kept.
 */
import { citesOutsideEvidence, evidenceClassifier, type EvidenceContext } from "./predict-evidence-classifier.js";
import type { PredictedBug } from "./types.js";

export function applyHiddennessPolicy(
  bugs: PredictedBug[],
  evidence: EvidenceContext,
  maxObvious: number,
  warn: (m: string) => void,
): PredictedBug[] {
  const classify = evidenceClassifier(evidence);
  const hidden: PredictedBug[] = [];
  const obvious: PredictedBug[] = [];
  for (const b of bugs) {
    if (b.hiddenness === "needs-context") {
      if (citesOutsideEvidence(b.evidence, classify)) {
        hidden.push(b);
        continue;
      }
      warn(`[aoa] bug "${b.title}" claims needs-context but cites nothing that resolves outside the changed files; treating it as diff-visible`);
      obvious.push({ ...b, hiddenness: "diff-visible" });
      continue;
    }
    // A bug without a classification (not produced by the current prompt) counts as diff-visible.
    obvious.push(b.hiddenness ? b : { ...b, hiddenness: "diff-visible" });
  }
  const kept = obvious.slice(0, Math.max(0, maxObvious));
  for (const b of obvious.slice(kept.length)) {
    warn(`[aoa] dropping diff-visible bug "${b.title}": predict.maxObvious is ${maxObvious}`);
  }
  return [...hidden, ...kept];
}
