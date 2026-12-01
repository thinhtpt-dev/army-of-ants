import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extractJson, parseClaudeEnvelope } from "../../src/llm/claude-output-parser.js";
import { buildClaudeArgs, runClaude, toCliJsonSchema } from "../../src/llm/claude-runner.js";
import type { SpawnRequest, SpawnResult, Spawner } from "../../src/llm/process-spawner.js";
import type { ResolvedConfig } from "../../src/types.js";

const cfg = { claude: { bin: "claude-fake", model: "sonnet", timeoutMs: 1234 } } as unknown as ResolvedConfig;
const Answer = z.object({ answer: z.string() });

const envelope = (fields: Record<string, unknown>): SpawnResult => ({
  code: 0,
  stderr: "",
  stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, duration_ms: 900, ...fields }),
});

/** Fake spawner that replays canned results and records every request. */
function fakeSpawner(results: SpawnResult[]): Spawner & { calls: SpawnRequest[] } {
  const calls: SpawnRequest[] = [];
  const fn = (async (req: SpawnRequest) => {
    calls.push(req);
    const r = results.shift();
    if (!r) throw new Error("unexpected extra spawn");
    return r;
  }) as Spawner & { calls: SpawnRequest[] };
  fn.calls = calls;
  return fn;
}

const quiet = { log: () => undefined };

describe("extractJson", () => {
  it("handles plain JSON, ```json fences and surrounding prose", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here you go:\n```json\n{"a":2}\n```\nDone')).toEqual({ a: 2 });
    expect(extractJson('Result: {"a":3} — thanks')).toEqual({ a: 3 });
    expect(() => extractJson("no json here")).toThrow(/no JSON/);
  });
});

describe("parseClaudeEnvelope", () => {
  it("prefers structured_output over result", () => {
    const env = parseClaudeEnvelope(envelope({ structured_output: { answer: "s" }, result: '{"answer":"r"}' }).stdout);
    expect(env.payload).toEqual({ answer: "s" });
    expect(env.costUsd).toBe(0.01);
  });

  it("flags error envelopes and rejects non-JSON stdout", () => {
    expect(parseClaudeEnvelope(envelope({ is_error: true, result: "boom" }).stdout).isError).toBe(true);
    expect(() => parseClaudeEnvelope("Error: not logged in")).toThrow(/JSON envelope/);
  });
});

describe("buildClaudeArgs / schema", () => {
  it("emits the lean isolated flag set", () => {
    const args = buildClaudeArgs(cfg, { tools: "Read,Grep", addDirs: ["/kb"], mcpConfigPath: "/m.json", allowedTools: ["mcp__playwright"] }, "{}");
    expect(args.slice(0, 13)).toEqual([
      "-p", "--output-format", "json", "--setting-sources", "", "--strict-mcp-config", "--no-session-persistence",
      "--permission-mode", "bypassPermissions", "--tools", "Read,Grep", "--json-schema", "{}",
    ]);
    expect(args).toEqual(expect.arrayContaining(["--model", "sonnet", "--add-dir", "/kb", "--mcp-config", "/m.json", "--allowedTools", "mcp__playwright"]));
    expect(args).not.toContain("--bare");
  });

  it("drops the $schema URI the CLI cannot resolve", () => {
    const s = JSON.parse(toCliJsonSchema(Answer));
    expect(s.$schema).toBeUndefined();
    expect(s.required).toEqual(["answer"]);
  });
});

describe("runClaude", () => {
  it("returns structured_output and passes prompt on stdin with the configured timeout", async () => {
    const spawn = fakeSpawner([envelope({ structured_output: { answer: "42" } })]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q?", schema: Answer, tools: "", spawner: spawn, ...quiet })).resolves.toEqual({ answer: "42" });
    expect(spawn.calls[0]).toMatchObject({ bin: "claude-fake", input: "Q?", timeoutMs: 1234 });
  });

  it("falls back to fenced JSON in result", async () => {
    const spawn = fakeSpawner([envelope({ result: '```json\n{"answer":"fenced"}\n```' })]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q", schema: Answer, tools: "", spawner: spawn, ...quiet })).resolves.toEqual({ answer: "fenced" });
  });

  it("retries once with the validation error appended, then succeeds", async () => {
    const spawn = fakeSpawner([envelope({ structured_output: { answer: 1 } }), envelope({ structured_output: { answer: "ok" } })]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q", schema: Answer, tools: "", spawner: spawn, ...quiet })).resolves.toEqual({ answer: "ok" });
    expect(spawn.calls).toHaveLength(2);
    expect(spawn.calls[1]!.input).toMatch(/^Q\n\n---\nYour previous answer was rejected/);
    expect(spawn.calls[1]!.input).toContain("answer");
  });

  it("throws after the retry also fails validation", async () => {
    const spawn = fakeSpawner([envelope({ result: "not json" }), envelope({ structured_output: {} })]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q", schema: Answer, tools: "", spawner: spawn, ...quiet })).rejects.toThrow(/failed schema validation after 2 attempts/);
  });

  it("does not retry hard errors", async () => {
    const spawn = fakeSpawner([envelope({ is_error: true, result: "rate limited" })]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q", schema: Answer, tools: "", spawner: spawn, ...quiet })).rejects.toThrow(/rate limited/);
    const crash = fakeSpawner([{ code: 1, stdout: "", stderr: "auth failed" }]);
    await expect(runClaude(cfg, { label: "t", prompt: "Q", schema: Answer, tools: "", spawner: crash, ...quiet })).rejects.toThrow(/auth failed/);
  });
});
