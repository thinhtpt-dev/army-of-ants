/**
 * Verify preflight: proves the verifier's tooling works BEFORE any issue is
 * touched, so a broken setup (staging down, probe not built, Chromium missing)
 * fails the run loudly instead of being recorded as `inconclusive` verdicts.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { PLAYWRIGHT_MCP_PACKAGE, probeEnv } from "./llm/verify-sandbox.js";
import type { PredictedBug, Service } from "./types.js";

/** Any HTTP response within this window counts as reachable. */
export const REACHABILITY_TIMEOUT_MS = 10_000;
/** First `npx` use may download the pinned MCP package. */
const NPX_TIMEOUT_MS = 180_000;
const PROBE_TIMEOUT_MS = 30_000;

export interface PreflightChecks {
  /** Throws unless `url` answers with any HTTP response. */
  reachable(url: string): Promise<void>;
  /** Throws unless the compiled probe starts and answers with its usage error. */
  probeRunnable(probePath: string, services: Service[]): Promise<void>;
  /** Throws unless the pinned Playwright MCP runs and its Chromium build is installed. */
  playwrightReady(): Promise<void>;
}

export interface PreflightInput {
  services: Service[];
  probePath: string;
  bugs: PredictedBug[];
}

export const needsBrowser = (bugs: PredictedBug[]): boolean => bugs.some((b) => b.repro.some((s) => s.kind === "browser"));

/** Runs every check (no short-circuit, so one run reports every problem); returns the failures. */
export async function runVerifyPreflight(input: PreflightInput, checks: PreflightChecks = realPreflightChecks): Promise<string[]> {
  const urls = [...new Set(input.services.map((s) => s.deployedUrl))];
  const jobs: Array<[string, Promise<void>]> = [
    ...urls.map((u): [string, Promise<void>] => [`deployedUrl ${u} unreachable`, checks.reachable(u)]),
    ["HTTP probe not runnable", checks.probeRunnable(input.probePath, input.services)],
  ];
  if (needsBrowser(input.bugs)) jobs.push(["Playwright not ready", checks.playwrightReady()]);
  const results = await Promise.allSettled(jobs.map(([, p]) => p));
  return results.flatMap((r, i) => (r.status === "rejected" ? [`${jobs[i]![0]}: ${errorText(r.reason)}`] : []));
}

function errorText(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  // undici puts the useful part (ECONNREFUSED, ENOTFOUND, timeout) in `cause`.
  const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? e.message;
}

interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** execFile without a shell that resolves with the exit code instead of rejecting on non-zero. */
function exec(bin: string, args: string[], o: { env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: o.env ?? process.env, timeout: o.timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      if (err && code === null) {
        reject(new Error(err.killed ? `${bin} timed out after ${o.timeoutMs}ms` : err.message));
        return;
      }
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** The most telling line of a failed command's output: the first `...Error:` line, else the first non-empty one. */
export function summarizeFailureOutput(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines.find((l) => /^[A-Za-z]*Error\b/.test(l)) ?? lines[0] ?? "no output").slice(0, 300);
}

/** Parses `install --dry-run chromium` output for the Chromium build's install location. */
export function chromiumInstallLocation(dryRunOutput: string): string | undefined {
  return /\(playwright chromium v\d+\)\s*\n\s*Install location:\s*(\S.*?)\s*$/m.exec(dryRunOutput)?.[1];
}

export const PLAYWRIGHT_INSTALL_HINT = `npx -y ${PLAYWRIGHT_MCP_PACKAGE} install-browser chromium`;

export const realPreflightChecks: PreflightChecks = {
  async reachable(url) {
    const res = await fetch(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS) });
    await res.body?.cancel();
  },

  async probeRunnable(probePath, services) {
    // No arguments: a working probe validates its env, then rejects with its usage text (exit 2) without any request.
    const env = { PATH: process.env.PATH ?? "", ...probeEnv(services, tmpdir()) };
    const r = await exec("node", [probePath], { env, timeoutMs: PROBE_TIMEOUT_MS });
    if (r.code !== 2 || !r.stdout.includes("usage:")) {
      throw new Error(`node ${probePath} exited ${r.code}: ${summarizeFailureOutput(r.stderr || r.stdout)}`);
    }
  },

  async playwrightReady() {
    // Runs the pinned MCP package itself (proves npx can fetch and start it) and asks where its Chromium must be.
    const r = await exec("npx", ["-y", PLAYWRIGHT_MCP_PACKAGE, "install-browser", "--dry-run", "chromium"], { timeoutMs: NPX_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`npx -y ${PLAYWRIGHT_MCP_PACKAGE} exited ${r.code}: ${summarizeFailureOutput(r.stderr || r.stdout)}`);
    const location = chromiumInstallLocation(r.stdout);
    if (!location) throw new Error(`could not find the Chromium install location in the output of ${PLAYWRIGHT_MCP_PACKAGE} install-browser --dry-run`);
    if (!existsSync(location)) throw new Error(`Chromium is not installed at ${location}; run \`${PLAYWRIGHT_INSTALL_HINT}\``);
  },
};
