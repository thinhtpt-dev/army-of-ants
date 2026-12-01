/**
 * Injectable process runner used by the Claude runner. Tests replace it with
 * a fake; production uses child_process.spawn without a shell so prompts and
 * schemas are never interpreted by one.
 */
import { spawn } from "node:child_process";

export interface SpawnRequest {
  bin: string;
  args: string[];
  /** Written to stdin, then stdin is closed. */
  input: string;
  timeoutMs: number;
  cwd?: string;
}

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>;

/** Grace period between SIGTERM and SIGKILL when a run exceeds its timeout. */
const KILL_GRACE_MS = 5_000;

export const nodeSpawner: Spawner = (req) =>
  new Promise((resolve, reject) => {
    const child = spawn(req.bin, req.args, { cwd: req.cwd, stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, req.timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      reject(new Error(`failed to start ${req.bin}: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (timedOut) reject(new Error(`${req.bin} timed out after ${req.timeoutMs}ms`));
      else resolve({ code, stdout, stderr });
    });
    child.stdin.on("error", () => undefined); // early exit is reported by "close"
    child.stdin.end(req.input);
  });
