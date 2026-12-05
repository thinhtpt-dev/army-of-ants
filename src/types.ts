/**
 * Shared contracts for army-of-ants. Every module depends on these schemas,
 * so changes here ripple through KB, predict, verify and GitHub layers.
 */
import { z } from "zod";
import { deployedUrlProblem, gitUrlCredentialProblem } from "./url-credential-checks.js";

/** Bug categories the predictor is allowed to emit. */
export const BUG_TYPES = ["ui-ux", "performance", "gap", "edge-case"] as const;
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;
/**
 * Whether a reviewer reading only the diff could spot the bug ("diff-visible"), or it
 * needs code, data or history outside the diff to see ("needs-context").
 */
export const HIDDENNESS = ["diff-visible", "needs-context"] as const;
export type Hiddenness = (typeof HIDDENNESS)[number];

/** One executable reproduction step the verifier agent can run against a deployed env. */
export const ReproStepSchema = z.object({
  kind: z.enum(["http", "browser"]),
  /** Service name from config; its deployedUrl is the base for `target`. */
  service: z.string(),
  /** Path (e.g. "/api/orders") or page route for browser steps. */
  target: z.string(),
  /** Human-readable action, e.g. "POST {\"qty\":0}" or "click Add to cart 120 times". */
  action: z.string(),
  /** What the buggy behaviour looks like when observed. */
  expectBug: z.string(),
});
export type ReproStep = z.infer<typeof ReproStepSchema>;

export const PredictedBugSchema = z.object({
  title: z.string().min(5).max(120),
  type: z.enum(BUG_TYPES),
  severity: z.enum(SEVERITIES),
  service: z.string(),
  /** Why this is likely a bug; must cite evidence. */
  rationale: z.string(),
  /** File:line references in the diff or KB backing the rationale (at least one). */
  evidence: z.array(z.string()).min(1),
  repro: z.array(ReproStepSchema).min(1),
  expected: z.string(),
  /** Set when this bug is the same as an already-filed issue for this PR (re-predict dedupe). */
  existingIssue: z.number().int().positive().optional(),
  /** Optional so issue bodies filed before this field existed still parse. */
  hiddenness: z.enum(HIDDENNESS).optional(),
  /** Why a reviewer reading only the diff would miss this bug. */
  whyHidden: z.string().optional(),
});
export type PredictedBug = z.infer<typeof PredictedBugSchema>;

/** whyHidden is rendered into the issue body as is, so model output is bounded. */
export const MAX_WHY_HIDDEN_CHARS = 1_000;

/**
 * Stricter schema for what the predictor model returns: new predictions must classify
 * every bug. Its output is assignable to PredictedBug, so the rest of predict is unchanged.
 */
export const ModelPredictedBugSchema = PredictedBugSchema.extend({
  hiddenness: z.enum(HIDDENNESS),
  whyHidden: z.string().min(1).max(MAX_WHY_HIDDEN_CHARS),
});
export const ModelPredictionSchema = z.object({
  bugs: z.array(ModelPredictedBugSchema).max(8),
});

export const VERDICTS = ["reproduced", "not-reproduced", "inconclusive"] as const;
export const VerificationSchema = z.object({
  verdict: z.enum(VERDICTS),
  /** What the agent did and observed, in order. */
  observations: z.array(z.string()),
  /** Evidence files (relative to the artifact dir), listed by aoa after the run; never taken from the model. */
  artifacts: z.array(z.string()).default([]),
  summary: z.string(),
  /**
   * Set by the model when its own tools (HTTP probe, Playwright MCP, browser) could not
   * run, as opposed to the app misbehaving. Treated like a runner failure: no verdict.
   */
  toolingFailure: z.boolean().optional(),
  toolingFailureReason: z.string().optional(),
});
export type Verification = z.infer<typeof VerificationSchema>;

/** What the verifier model returns; aoa adds `artifacts` itself. */
export const VerifierOutputSchema = VerificationSchema.omit({ artifacts: true });
export type VerifierOutput = z.infer<typeof VerifierOutputSchema>;

/** ---- Config (army-of-ants.yml) ---- */
/** A GitHub `owner/name` slug; `.` and `..` are not valid names. */
export const REPO_SLUG_RE = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;

export const KbSourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local"),
    name: z.string(),
    path: z.string(),
    include: z.array(z.string()).optional(),
    /** owner/name of the GitHub repo this folder is a checkout of (its root), if any. */
    repo: z.string().optional(),
  }),
  z.object({
    type: z.literal("git"),
    name: z.string(),
    url: z.string().superRefine((url, ctx) => {
      const problem = gitUrlCredentialProblem(url);
      if (problem) ctx.addIssue({ code: "custom", message: `git source url ${problem}` });
    }),
    ref: z.string().optional(),
    include: z.array(z.string()).optional(),
    /** owner/name of the GitHub repo this clones; derived from `url` when unset. */
    repo: z.string().optional(),
  }),
  z.object({
    type: z.literal("issues"),
    name: z.string(),
    repo: z.string(),
    labels: z.array(z.string()).default(["bug"]),
    limit: z.number().int().positive().default(200),
  }),
]);
export type KbSource = z.infer<typeof KbSourceSchema>;

export const ServiceSchema = z.object({
  name: z.string(),
  /** owner/name on GitHub; used to match the PR's repo to a service. */
  repo: z.string().optional(),
  /** Sub-directory inside the repo owned by this service (monorepo support). */
  path: z.string().optional(),
  deployedUrl: z.string().superRefine((url, ctx) => {
    const problem = deployedUrlProblem(url);
    if (problem) ctx.addIssue({ code: "custom", message: `deployedUrl ${problem}` });
  }),
  description: z.string().optional(),
  /** Names of services this one calls or is called by. */
  integratesWith: z.array(z.string()).default([]),
});
export type Service = z.infer<typeof ServiceSchema>;

export const ConfigSchema = z.object({
  /** Where the KB mirror and vector DB live. Defaults to ~/.army-of-ants. */
  home: z.string().optional(),
  services: z.array(ServiceSchema).min(1),
  kb: z.object({ sources: z.array(KbSourceSchema).default([]) }).default({ sources: [] }),
  predict: z
    .object({
      maxBugs: z.number().int().min(1).max(8).default(8),
      topK: z.number().int().positive().default(12),
      /** Most "diff-visible" bugs kept per run; a code-review agent already covers those. */
      maxObvious: z.number().int().min(0).max(8).default(2),
    })
    .default({ maxBugs: 8, topK: 12, maxObvious: 2 }),
  claude: z
    .object({ bin: z.string().default("claude"), model: z.string().optional(), timeoutMs: z.number().int().default(600_000) })
    .default({ bin: "claude", timeoutMs: 600_000 }),
  /** Where predicted-bug issues live. Unset: each PR's own repo. */
  issues: z
    .object({ repo: z.string().regex(REPO_SLUG_RE, "issues.repo must be owner/name").optional() })
    .optional(),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Resolved runtime config with absolute paths. */
export interface ResolvedConfig extends Config {
  home: string;
  kbDir: string;
  dbPath: string;
  configDir: string;
}

/** A chunk returned from KB search. */
export interface KbHit {
  source: string;
  /** Path relative to kbDir, starting with the source name (`<source>/<path in source>`). */
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  score: number;
}

/** Labels managed on predicted-bug issues. */
export const LABELS = {
  root: "bug-first",
  predicted: "predicted",
  confirmed: "bug-confirmed",
  notReproduced: "bug-not-reproduced",
  needsHuman: "needs-human",
  type: (t: string) => `type:${t}`,
} as const;
