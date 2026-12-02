/**
 * Injectable process runner used by the Claude runner. Tests replace it with
 * a fake; production uses child_process.spawn without a shell so prompts and
 * schemas are never interpreted by one. The child runs in its own process group
 * so a timeout also kills its descendants (Playwright MCP, Chromium, Bash), and
 * after a normal exit any stragglers in the group get SIGTERM, then SIGKILL.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { registerCleanup } from "../process-cleanup-registry.js";

export interface SpawnRequest {
  bin: string;
  args: string[];
  /** Written to stdin, then stdin is closed. */
  input: string;
  timeoutMs: number;
  cwd?: string;
  /** Complete environment for the child (already scrubbed by the caller). */
  env: Record<string, string>;
}

export interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Spawner = (req: SpawnRequest) => Promise<SpawnResult>;

/** Grace period between SIGTERM and SIGKILL when a run exceeds its timeout. */
const KILL_GRACE_MS = 5_000;
/** Grace period between SIGTERM and SIGKILL for stragglers after the leader exited normally. */
export const STRAGGLER_GRACE_MS = 3_000;

/** True while any process in the group led by `pid` is alive. */
export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    // EPERM means a process exists but belongs to someone else: still alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The leader exited normally, but npx / the MCP server / Chromium may outlive it:
 * SIGTERM the group now and SIGKILL it after a grace period if anything is left.
 * The pending kill stays registered so an earlier aoa exit still SIGKILLs the group.
 */
function reapStragglers(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || !processGroupAlive(pid)) return;
  killProcessGroup(child, "SIGTERM");
  const unregister = registerCleanup(() => killProcessGroup(child, "SIGKILL"));
  setTimeout(() => {
    unregister();
    if (processGroupAlive(pid)) killProcessGroup(child, "SIGKILL");
  }, STRAGGLER_GRACE_MS).unref();
}

/** Signals the whole process group led by `child`; falls back to the child alone. */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

export const nodeSpawner: Spawner = (req) =>
  new Promise((resolve, reject) => {
    const child = spawn(req.bin, req.args, { cwd: req.cwd, stdio: ["pipe", "pipe", "pipe"], env: req.env, detached: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killProcessGroup(child, "SIGKILL"), KILL_GRACE_MS);
    }, req.timeoutMs);
    // Ctrl-C / SIGTERM / SIGHUP / exit of aoa must not leave a detached claude group behind.
    const unregister = registerCleanup(() => killProcessGroup(child, "SIGKILL"));
    const cleanup = (): void => {
      clearTimeout(timer);
      unregister();
    };
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      cleanup();
      clearTimeout(killTimer);
      reject(new Error(`failed to start ${req.bin}: ${e.message}`));
    });
    child.on("close", (code) => {
      cleanup();
      if (timedOut) {
        // The leader exited; make sure stragglers in the group are gone too, then stop the SIGKILL timer.
        killProcessGroup(child, "SIGKILL");
        clearTimeout(killTimer);
        reject(new Error(`${req.bin} timed out after ${req.timeoutMs}ms`));
      } else {
        reapStragglers(child);
        resolve({ code, stdout, stderr });
      }
    });
    child.stdin.on("error", () => undefined); // early exit is reported by "close"
    child.stdin.end(req.input);
  });
