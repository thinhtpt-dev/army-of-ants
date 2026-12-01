/**
 * Runs `claude -p` as an isolated, schema-constrained worker: no user/project
 * settings, no ambient MCP servers, no session persistence, `dontAsk` permission
 * mode (anything not pre-allowed is denied) and a scrubbed environment. The
 * answer is validated with zod; by default one retry is made with the validation
 * error fed back (callers whose runs have side effects pass `retries: 0`).
 */
import { z } from "zod";
import type { ResolvedConfig } from "../types.js";
import { buildClaudeChildEnv } from "./claude-child-env.js";
import { parseClaudeEnvelope } from "./claude-output-parser.js";
import { nodeSpawner, type Spawner } from "./process-spawner.js";

export interface ClaudeRunOptions<S extends z.ZodType> {
  /** Short label used in stderr logs, e.g. "predict owner/repo#12". */
  label: string;
  prompt: string;
  schema: S;
  /** Built-in tools made available, comma-separated (e.g. "Read,Grep,Glob"); "" disables all. */
  tools: string;
  /** Permission allow rules, e.g. "Bash(node /x/probe.js:*)" or "mcp__playwright__browser_click". */
  allowedTools?: string[];
  /** Permission deny rules; they win over allow rules. */
  disallowedTools?: string[];
  mcpConfigPath?: string;
  /** Working directory; in dontAsk mode read tools are confined to it. */
  cwd?: string;
  /** Extra env vars for the child (must be allowlisted, e.g. AOA_*). */
  extraEnv?: Record<string, string>;
  /** Test seam; defaults to a real child_process spawner. */
  spawner?: Spawner;
  /** Where cost/duration lines go; defaults to stderr. */
  log?: (line: string) => void;
  /**
   * Re-runs after invalid structured output, with the validation error appended.
   * Default 1. Use 0 when a run has side effects (verify executes repro steps).
   */
  retries?: number;
}

export const DEFAULT_SCHEMA_RETRIES = 1;

/**
 * zod emits a draft 2020-12 `$schema` URI that the claude CLI's validator does
 * not register ("no schema with key or ref"), so it is dropped; the remaining
 * keywords are draft-agnostic.
 */
export function toCliJsonSchema(schema: z.ZodType): string {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return JSON.stringify(rest);
}

export function buildClaudeArgs(
  cfg: Pick<ResolvedConfig, "claude">,
  o: Pick<ClaudeRunOptions<z.ZodType>, "tools" | "allowedTools" | "disallowedTools" | "mcpConfigPath">,
  jsonSchema: string,
): string[] {
  const args = [
    "-p",
    "--output-format", "json",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--permission-mode", "dontAsk",
    "--tools", o.tools,
    "--json-schema", jsonSchema,
  ];
  if (cfg.claude.model) args.push("--model", cfg.claude.model);
  if (o.mcpConfigPath) args.push("--mcp-config", o.mcpConfigPath);
  // Variadic flags: one rule per argv entry (rules may contain spaces); the prompt travels on stdin.
  if (o.allowedTools?.length) args.push("--allowedTools", ...o.allowedTools);
  if (o.disallowedTools?.length) args.push("--disallowedTools", ...o.disallowedTools);
  return args;
}

export async function runClaude<S extends z.ZodType>(cfg: ResolvedConfig, o: ClaudeRunOptions<S>): Promise<z.output<S>> {
  const spawner = o.spawner ?? nodeSpawner;
  const log = o.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const jsonSchema = toCliJsonSchema(o.schema);
  const args = buildClaudeArgs(cfg, o, jsonSchema);
  const env = buildClaudeChildEnv(process.env, o.extraEnv);
  const retries = o.retries ?? DEFAULT_SCHEMA_RETRIES;
  if (!Number.isInteger(retries) || retries < 0) throw new Error(`[${o.label}] retries must be a non-negative integer, got ${retries}`);
  const maxAttempts = retries + 1;
  let prompt = o.prompt;
  let lastError = "";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const started = Date.now();
    const res = await spawner({ bin: cfg.claude.bin, args, input: prompt, timeoutMs: cfg.claude.timeoutMs, cwd: o.cwd, env });
    let envelope;
    try {
      envelope = parseClaudeEnvelope(res.stdout);
    } catch (e) {
      throw new Error(`[${o.label}] claude exited ${res.code}: ${(e as Error).message}${res.stderr ? `\nstderr: ${res.stderr.trim().slice(0, 1000)}` : ""}`);
    }
    const cost = envelope.costUsd !== undefined ? `$${envelope.costUsd.toFixed(4)}` : "n/a";
    log(`[aoa] claude ${o.label} attempt ${attempt}: cost ${cost}, ${((envelope.durationMs ?? Date.now() - started) / 1000).toFixed(1)}s`);
    if (envelope.isError) throw new Error(`[${o.label}] claude reported an error: ${envelope.resultText.slice(0, 1000) || res.stderr.trim()}`);
    if (res.code !== 0) throw new Error(`[${o.label}] claude exited ${res.code}${res.stderr ? `: ${res.stderr.trim().slice(0, 1000)}` : ""}`);

    if (envelope.payloadError) {
      lastError = envelope.payloadError;
    } else {
      const parsed = o.schema.safeParse(envelope.payload);
      if (parsed.success) return parsed.data;
      lastError = z.prettifyError(parsed.error);
    }
    log(`[aoa] claude ${o.label}: invalid structured output (${lastError.split("\n")[0]})${attempt < maxAttempts ? ", retrying" : ""}`);
    prompt = `${o.prompt}\n\n---\nYour previous answer was rejected because it did not match the required JSON schema:\n${lastError}\nReturn a corrected answer that satisfies the schema exactly.`;
  }
  throw new Error(`[${o.label}] claude output failed schema validation after ${maxAttempts} attempt${maxAttempts === 1 ? "" : "s"}: ${lastError}`);
}
