/**
 * Permission sandbox for the verify agent. Under `--permission-mode dontAsk` the
 * agent may only (a) run the HTTP probe via one exact Bash prefix and (b) use a
 * curated set of Playwright MCP tools restricted to the deployed origins. It has
 * no Read/Write tools and no curl, and its environment is scrubbed by the runner.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PROBE_FILE_RE, PROBE_MANIFEST_FILE } from "../probe/http-probe-execute.js";
import type { Service } from "../types.js";

export const PLAYWRIGHT_MCP_PACKAGE = "@playwright/mcp@0.0.86";

/**
 * Core Playwright MCP tools the verifier may call. Deliberately excluded:
 * browser_run_code_unsafe (arbitrary JS in the MCP server process = RCE) and
 * browser_file_upload / browser_drop (would read local files into the page).
 */
export const PLAYWRIGHT_ALLOWED_TOOLS = [
  "browser_click", "browser_close", "browser_console_messages", "browser_drag", "browser_emulate_media",
  "browser_evaluate", "browser_fill_form", "browser_find", "browser_handle_dialog", "browser_hover",
  "browser_navigate", "browser_navigate_back", "browser_network_request", "browser_network_requests",
  "browser_press_key", "browser_resize", "browser_select_option", "browser_snapshot", "browser_tabs",
  "browser_take_screenshot", "browser_type", "browser_wait_for",
] as const;

/** Deny rules win in every mode; kept as defence in depth on top of the explicit allowlist. */
export const PLAYWRIGHT_DENIED_TOOLS = ["browser_run_code_unsafe", "browser_file_upload", "browser_drop"] as const;

/** Paths that can sit unquoted inside a `Bash(node <path>:*)` rule and a shell command. */
const SHELL_SAFE_PATH = /^[A-Za-z0-9_./-]+$/;

export interface ProbeCommand {
  /** Shell-safe absolute path to the probe script (a symlink when the real path is not shell-safe). */
  path: string;
  /** Removes the temporary symlink directory, if one was created. */
  cleanup: () => void;
}

/** Locates dist/verify-http-probe-cli.js next to the compiled verify module. */
export function defaultProbeScriptPath(): string {
  return fileURLToPath(new URL("../verify-http-probe-cli.js", import.meta.url));
}

/**
 * Returns a shell-safe path to the probe. Paths with spaces or shell metacharacters
 * are exposed through a symlink in a fresh temp dir so the allow rule and the
 * prompt never need quoting (quoted commands would not match the prefix rule).
 */
export function prepareProbeCommand(scriptPath = defaultProbeScriptPath()): ProbeCommand {
  if (!existsSync(scriptPath)) throw new Error(`HTTP probe not found at ${scriptPath}; run \`pnpm build\` first`);
  if (SHELL_SAFE_PATH.test(scriptPath)) return { path: scriptPath, cleanup: () => undefined };
  for (const base of [tmpdir(), "/tmp"]) {
    if (!SHELL_SAFE_PATH.test(base)) continue;
    const dir = mkdtempSync(join(base, "aoa-probe-"));
    const link = join(dir, "verify-http-probe-cli.js");
    symlinkSync(scriptPath, link);
    return { path: link, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  throw new Error(`cannot create a shell-safe path for the HTTP probe (${scriptPath})`);
}

export const probeInvocation = (probePath: string): string => `node ${probePath}`;

export function verifyAllowedTools(probePath: string): string[] {
  return [`Bash(${probeInvocation(probePath)}:*)`, ...PLAYWRIGHT_ALLOWED_TOOLS.map((t) => `mcp__playwright__${t}`)];
}

export const verifyDisallowedTools = (): string[] => PLAYWRIGHT_DENIED_TOOLS.map((t) => `mcp__playwright__${t}`);

/** Origins (scheme://host:port) of every configured deployedUrl, de-duplicated, config order. */
export function deployedOrigins(services: Service[]): string[] {
  return [...new Set(services.map((s) => new URL(s.deployedUrl).origin))];
}

/** Env read by the probe: service -> deployedUrl map and where to save exchanges. */
export function probeEnv(services: Service[], artifactDir: string): Record<string, string> {
  const map = Object.fromEntries(services.map((s) => [s.name, s.deployedUrl]));
  return { AOA_ALLOWED_ORIGINS: JSON.stringify(map), AOA_ARTIFACT_DIR: artifactDir };
}

/**
 * Playwright output sub-folder of an issue's artifact dir. It is also claude's cwd,
 * so Playwright's file roots (output dir + workspace) both stop there and the
 * model cannot write next to the probe files or the probe manifest.
 */
export const PLAYWRIGHT_OUTPUT_SUBDIR = "playwright";
export const playwrightOutputDir = (artifactDir: string): string => join(artifactDir, PLAYWRIGHT_OUTPUT_SUBDIR);

/**
 * MCP config: pinned, headless, isolated Playwright (the `chromium` build from the
 * ms-playwright cache, not a system Chrome) limited to the deployed origins.
 */
export function playwrightMcpConfig(outputDir: string, origins: string[]): string {
  const args = [
    "-y", PLAYWRIGHT_MCP_PACKAGE, "--browser", "chromium", "--headless", "--isolated", "--no-webmcp",
    "--output-dir", outputDir, "--allowed-origins", origins.join(";"),
  ];
  return JSON.stringify({ mcpServers: { playwright: { command: "npx", args } } }, null, 2);
}

/** Probe files recorded in the probe's manifest that still exist, in recorded order, de-duplicated. */
function manifestProbeFiles(artifactDir: string): string[] {
  const manifest = join(artifactDir, PROBE_MANIFEST_FILE);
  if (!existsSync(manifest)) return [];
  const files = new Set<string>();
  for (const line of readFileSync(manifest, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let file: unknown;
    try {
      file = (JSON.parse(line) as { file?: unknown }).file;
    } catch {
      continue; // a torn line from an interrupted probe is not evidence
    }
    if (typeof file === "string" && PROBE_FILE_RE.test(file) && existsSync(join(artifactDir, file))) files.add(file);
  }
  return [...files];
}

/** Every file under `dir`, relative to `root`, sorted. */
function walkFiles(dir: string, root: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(full, root));
    else if (e.isFile()) out.push(relative(root, full));
  }
  return out.sort();
}

/**
 * Evidence list, computed by aoa, never taken from the model: probe exchanges the
 * probe recorded in its manifest, then every file in the Playwright output folder
 * (Playwright tools accept a model-chosen filename, so those names are not proof).
 */
export function listArtifactFiles(artifactDir: string): string[] {
  return [...manifestProbeFiles(artifactDir), ...walkFiles(playwrightOutputDir(artifactDir), artifactDir)];
}
