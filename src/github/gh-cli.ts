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
  /** Max stdout bytes before gh is killed and the call rejects (default 64 MiB). */
  maxOutputBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Prefix of the error raised when stdout exceeds maxOutputBytes (matched by callers with fallbacks). */
export const OUTPUT_LIMIT_ERROR = "gh output exceeded";

/** Runs `gh <args>` and resolves with stdout; rejects with a descriptive error on non-zero exit. */
export function runGh(args: string[], opts: GhOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`gh ${summarize(args)} timed out after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    let bytes = 0;
    child.stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      if (bytes > maxBytes) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new Error(`${OUTPUT_LIMIT_ERROR} ${maxBytes} bytes: gh ${summarize(args)}`));
        return;
      }
      chunks.push(d);
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`failed to start gh (is it installed and on PATH?): ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(chunks).toString("utf8");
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
