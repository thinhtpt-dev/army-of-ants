/** Thin promise wrapper around execFile for git/gh calls; never goes through a shell. */
import { execFile } from "node:child_process";

export interface RunOptions {
  cwd?: string;
  /** Defaults to 64 MiB; `gh issue list --json body` can be large. */
  maxBuffer?: number;
}

export function runCommand(bin: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
        // Never block waiting for interactive credentials.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message).trim();
          reject(new Error(`${bin} ${args.join(" ")} failed: ${detail}`));
          return;
        }
        resolvePromise(String(stdout));
      },
    );
  });
}
