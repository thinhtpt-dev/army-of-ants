/**
 * Production wiring of the verify state machine: one sandboxed `claude -p` run
 * per issue (no schema retry: a retry would re-execute state-changing repro
 * steps) and idempotent GitHub writes (aoa's own verdict comment is edited, not
 * duplicated, when an earlier run failed after commenting).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { closeIssue } from "./github/bug-issues.js";
import { editIssueLabels } from "./github/labels.js";
import { upsertOwnMarkerComment } from "./github/own-marker-comment.js";
import type { PrRef } from "./github/pr-ref.js";
import { runClaude } from "./llm/claude-runner.js";
import { buildVerifyPrompt } from "./llm/verify-prompt.js";
import {
  deployedOrigins, listArtifactFiles, playwrightMcpConfig, playwrightOutputDir, probeEnv, verifyAllowedTools, verifyDisallowedTools,
} from "./llm/verify-sandbox.js";
import { renderVerificationComment, VERIFICATION_MARKER } from "./report/console-and-comment-formatters.js";
import { VerifierOutputSchema, type ResolvedConfig, type Verification } from "./types.js";
import type { VerifyActions, VerifyTarget } from "./verify-issues-sequentially.js";

/** Verify runs have side effects on the deployed env, so invalid output is a runner failure, never a re-run. */
export const VERIFY_SCHEMA_RETRIES = 0;

export const artifactDirFor = (cfg: ResolvedConfig, ref: PrRef, issue: number): string =>
  join(cfg.home, "artifacts", `${ref.owner}-${ref.repo}-${ref.number}`, String(issue));

/** Keeps the operator's home path out of public comments. */
const displayPath = (p: string): string => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

export function realVerifyActions(
  cfg: ResolvedConfig, ref: PrRef, issuesRepo: string, slug: string, probePath: string, mcpDir: string, log: (line: string) => void,
): VerifyActions {
  const origins = deployedOrigins(cfg.services);
  return {
    log,
    verify: async (issue: VerifyTarget): Promise<Verification> => {
      const artifactDir = artifactDirFor(cfg, ref, issue.number);
      // Fresh dir per attempt: the evidence list must describe this run only.
      rmSync(artifactDir, { recursive: true, force: true });
      const outputDir = playwrightOutputDir(artifactDir);
      mkdirSync(outputDir, { recursive: true });
      const mcpConfigPath = join(mcpDir, `playwright-${issue.number}.json`);
      writeFileSync(mcpConfigPath, playwrightMcpConfig(outputDir, origins));
      const out = await runClaude(cfg, {
        label: `verify ${slug} #${issue.number}`,
        prompt: buildVerifyPrompt({ issue: issue.number, bug: issue.bug, services: cfg.services, probePath }),
        schema: VerifierOutputSchema,
        tools: "Bash",
        allowedTools: verifyAllowedTools(probePath),
        disallowedTools: verifyDisallowedTools(),
        mcpConfigPath,
        // cwd = Playwright output dir: Playwright's writable roots stop there, away from the probe files and manifest.
        cwd: outputDir,
        extraEnv: probeEnv(cfg.services, artifactDir),
        retries: VERIFY_SCHEMA_RETRIES,
      });
      return { ...out, artifacts: listArtifactFiles(artifactDir) };
    },
    renderComment: (issue, v) => renderVerificationComment(v, displayPath(artifactDirFor(cfg, ref, issue.number))),
    // Only `predicted` issues get here, so an own verdict comment can only be a leftover of a run that failed before the labels changed.
    comment: async (issue, body) => {
      await upsertOwnMarkerComment(issuesRepo, issue, VERIFICATION_MARKER, body);
    },
    editLabels: (issue, add, remove) => editIssueLabels(issuesRepo, issue, add, remove),
    close: (issue) => closeIssue(issuesRepo, issue),
  };
}
