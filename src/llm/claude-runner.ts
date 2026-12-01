/**
 * Runs `claude -p` as an isolated, schema-constrained worker: no user/project
 * settings, no ambient MCP servers, no session persistence. The answer is
 * validated with zod; one retry is made with the validation error fed back.
 */
import { z } from "zod";
import type { ResolvedConfig } from "../types.js";
import { parseClaudeEnvelope } from "./claude-output-parser.js";
import { nodeSpawner, type Spawner } from "./process-spawner.js";

export interface ClaudeRunOptions<S extends z.ZodType> {
  /** Short label used in stderr logs, e.g. "predict owner/repo#12". */
  label: string;
  prompt: string;
  schema: S;
  /** Built-in tools, comma-separated (e.g. "Read,Grep,Glob"); "" disables all. */
  tools: string;
  /** Extra allow-list entries, e.g. "mcp__playwright" for MCP tools. */
  allowedTools?: string[];
  addDirs?: string[];
  mcpConfigPath?: string;
  cwd?: string;
  /** Test seam; defaults to a real child_process spawner. */
  spawner?: Spawner;
  /** Where cost/duration lines go; defaults to stderr. */
  log?: (line: string) => void;
}

/** Total attempts = first try + one retry with the validation error appended. */
const MAX_ATTEMPTS = 2;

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
  o: Pick<ClaudeRunOptions<z.ZodType>, "tools" | "allowedTools" | "addDirs" | "mcpConfigPath">,
  jsonSchema: string,
): string[] {
  const args = [
    "-p",
    "--output-format", "json",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--permission-mode", "bypassPermissions",
    "--tools", o.tools,
    "--json-schema", jsonSchema,
  ];
  if (cfg.claude.model) args.push("--model", cfg.claude.model);
  if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(","));
  if (o.mcpConfigPath) args.push("--mcp-config", o.mcpConfigPath);
  // Variadic flag last-ish: each dir is its own argv entry; the prompt travels on stdin, not argv.
  for (const d of o.addDirs ?? []) args.push("--add-dir", d);
  return args;
}

export async function runClaude<S extends z.ZodType>(cfg: ResolvedConfig, o: ClaudeRunOptions<S>): Promise<z.output<S>> {
  const spawner = o.spawner ?? nodeSpawner;
  const log = o.log ?? ((l: string) => process.stderr.write(`${l}\n`));
  const jsonSchema = toCliJsonSchema(o.schema);
  const args = buildClaudeArgs(cfg, o, jsonSchema);
  let prompt = o.prompt;
  let lastError = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const started = Date.now();
    const res = await spawner({ bin: cfg.claude.bin, args, input: prompt, timeoutMs: cfg.claude.timeoutMs, cwd: o.cwd });
    let env;
    try {
      env = parseClaudeEnvelope(res.stdout);
    } catch (e) {
      throw new Error(`[${o.label}] claude exited ${res.code}: ${(e as Error).message}${res.stderr ? `\nstderr: ${res.stderr.trim().slice(0, 1000)}` : ""}`);
    }
    const cost = env.costUsd !== undefined ? `$${env.costUsd.toFixed(4)}` : "n/a";
    log(`[aoa] claude ${o.label} attempt ${attempt}: cost ${cost}, ${((env.durationMs ?? Date.now() - started) / 1000).toFixed(1)}s`);
    if (env.isError) throw new Error(`[${o.label}] claude reported an error: ${env.resultText.slice(0, 1000) || res.stderr.trim()}`);

    if (env.payloadError) {
      lastError = env.payloadError;
    } else {
      const parsed = o.schema.safeParse(env.payload);
      if (parsed.success) return parsed.data;
      lastError = z.prettifyError(parsed.error);
    }
    log(`[aoa] claude ${o.label}: invalid structured output (${lastError.split("\n")[0]})${attempt < MAX_ATTEMPTS ? ", retrying" : ""}`);
    prompt = `${o.prompt}\n\n---\nYour previous answer was rejected because it did not match the required JSON schema:\n${lastError}\nReturn a corrected answer that satisfies the schema exactly.`;
  }
  throw new Error(`[${o.label}] claude output failed schema validation after ${MAX_ATTEMPTS} attempts: ${lastError}`);
}
