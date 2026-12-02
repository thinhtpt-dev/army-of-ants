/**
 * The per-issue verify state machine, kept free of gh/claude so it is testable.
 *
 * - A verifier failure (spawn error, non-zero exit, timeout, invalid output) is NOT
 *   a verdict: the issue keeps `predicted` and is retried next run.
 * - A result flagged `toolingFailure` (probe/Playwright could not run) is handled
 *   the same way: nothing is written to GitHub.
 * - Only a model-returned `inconclusive` without `toolingFailure` becomes `needs-human`.
 * - GitHub writes go comment -> labels (add verdict, remove `predicted`) -> close.
 *   Removing `predicted` is the commit point; a failure before it leaves the issue
 *   eligible for the next run.
 */
import { LABELS, type PredictedBug, type Verification } from "./types.js";

/** Label transition per verdict; `predicted` is removed once a verdict is recorded. */
export const VERDICT_LABEL: Record<Verification["verdict"], string> = {
  reproduced: LABELS.confirmed,
  "not-reproduced": LABELS.notReproduced,
  inconclusive: LABELS.needsHuman,
};

export interface VerifyTarget {
  number: number;
  bug: PredictedBug;
  /** Current labels; an older verdict label (from a re-verify) is replaced, never kept alongside. */
  labels?: string[];
}

export interface VerifyActions {
  /** Runs the verifier; throws on runner/setup failure. */
  verify(issue: VerifyTarget): Promise<Verification>;
  /** Renders the issue comment for a verdict. */
  renderComment(issue: VerifyTarget, v: Verification): string;
  comment(issue: number, body: string): Promise<void>;
  editLabels(issue: number, add: string[], remove: string[]): Promise<void>;
  close(issue: number): Promise<void>;
  log(line: string): void;
}

export interface VerifyOutcome {
  /** Issues with a verdict from the model; `applied` = verdict labels recorded on GitHub. */
  verified: Array<{ issue: number; bug: PredictedBug; verification: Verification; applied: boolean }>;
  /** Human-readable failures; any entry means the command must exit non-zero. */
  failures: string[];
}

/**
 * Records a verdict on GitHub. `onLabelled` fires once the labels are applied, so
 * callers know the verdict is committed even if the final close fails.
 */
export async function applyVerdict(actions: VerifyActions, issue: VerifyTarget, v: Verification, onLabelled: () => void = () => undefined): Promise<void> {
  await actions.comment(issue.number, actions.renderComment(issue, v));
  const verdictLabel = VERDICT_LABEL[v.verdict];
  const olderVerdicts = (issue.labels ?? []).filter((l) => Object.values(VERDICT_LABEL).includes(l) && l !== verdictLabel);
  await actions.editLabels(issue.number, [verdictLabel], [LABELS.predicted, ...olderVerdicts]);
  onLabelled();
  if (v.verdict === "not-reproduced") await actions.close(issue.number);
}

/** `#N`, the default way log lines name an issue (in the PR's own repo). */
export const sameRepoIssueRef = (n: number): string => `#${n}`;

/**
 * Sequential on purpose: bugs may share state on the deployed env and browsers are heavy.
 * `issueRef` names an issue in log and failure lines (`owner/name#N` for a central issues repo).
 */
export async function verifyIssuesSequentially(
  issues: VerifyTarget[], actions: VerifyActions, o: { dryRun: boolean; issueRef?: (n: number) => string },
): Promise<VerifyOutcome> {
  const outcome: VerifyOutcome = { verified: [], failures: [] };
  const issueRef = o.issueRef ?? sameRepoIssueRef;
  for (const issue of issues) {
    const label = issueRef(issue.number);
    let verification: Verification;
    try {
      verification = await actions.verify(issue);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      actions.log(`[aoa] ${label}: verifier failed, issue left as "${LABELS.predicted}": ${msg}`);
      outcome.failures.push(`${label}: verifier failed: ${msg.split("\n")[0]}`);
      continue;
    }
    if (verification.toolingFailure) {
      const reason = verification.toolingFailureReason?.trim() || "no reason given";
      actions.log(`[aoa] ${label}: verifier tooling failed, issue left as "${LABELS.predicted}": ${reason}`);
      outcome.failures.push(`${label}: verifier tooling failed: ${reason.split("\n")[0]}`);
      continue;
    }
    actions.log(`[aoa] ${label}: ${verification.verdict}`);
    if (o.dryRun) {
      outcome.verified.push({ issue: issue.number, bug: issue.bug, verification, applied: false });
      continue;
    }
    let labelled = false;
    try {
      await applyVerdict(actions, issue, verification, () => (labelled = true));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      actions.log(`[aoa] ${label}: recording the ${verification.verdict} verdict on GitHub failed: ${msg}`);
      outcome.failures.push(`${label}: GitHub update failed: ${msg.split("\n")[0]}`);
    }
    outcome.verified.push({ issue: issue.number, bug: issue.bug, verification, applied: labelled });
  }
  return outcome;
}
