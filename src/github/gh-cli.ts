/**
 * Thin, shell-free wrapper over the `gh` CLI. Every GitHub call in army-of-ants
 * goes through `runGh` so errors carry the failing command and gh's stderr.
 */
import { spawn } from "node:child_process";

export interface GhOptions {
  /** Written to gh's stdin (used with `--body-file -` / `--input -`). */
  input?: string;
  /** Hard limit per gh call; GitHub API calls should never hang the CLI. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** Runs `gh <args>` and resolves with stdout; rejects with a descriptive error on non-zero exit. */
export function runGh(args: string[], opts: GhOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`gh ${summarize(args)} timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`failed to start gh (is it installed and on PATH?): ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`gh ${summarize(args)} exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
    child.stdin.on("error", () => undefined); // gh may exit before reading stdin; the close handler reports it
    child.stdin.end(opts.input ?? "");
  });
}

/** Runs gh and parses stdout as JSON. */
export async function runGhJson<T>(args: string[], opts: GhOptions = {}): Promise<T> {
  const out = await runGh(args, opts);
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new Error(`gh ${summarize(args)} returned non-JSON output: ${out.slice(0, 200)}`);
  }
}

/** Keeps error messages readable: never echo multi-KB bodies passed as args. */
function summarize(args: string[]): string {
  return args.map((a) => (a.length > 80 ? `${a.slice(0, 77)}...` : a)).join(" ");
}
