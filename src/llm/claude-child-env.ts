/**
 * Environment for spawned `claude` processes. The model can reach whatever the
 * child inherits (Bash children, MCP servers), so only an explicit allowlist is
 * passed: never GH_TOKEN, GITHUB_TOKEN, AWS_*, GOOGLE_* or other credentials.
 */

/** Exact variable names passed through unchanged when present. */
const ALLOWED_NAMES = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "TERM", "NODE_EXTRA_CA_CERTS", "CLAUDE_CONFIG_DIR",
  // Proxies so claude, npx and the probe keep working behind corporate networks.
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
]);

/**
 * Bash tool calls start the configured SHELL, which sources the user's rc files
 * (and any tokens exported there). A non-login POSIX sh skips them.
 */
const CHILD_SHELL = "/bin/sh";

/** Prefixes for locale, Claude auth/config and the probe's own settings. */
const ALLOWED_PREFIXES = ["LC_", "ANTHROPIC_", "CLAUDE_CODE_", "AOA_"];

export function isAllowedEnvName(name: string): boolean {
  return ALLOWED_NAMES.has(name) || ALLOWED_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Filters `source` to the allowlist, then applies `extra` (e.g. AOA_ALLOWED_ORIGINS).
 * `extra` keys must themselves be allowlisted so a caller cannot smuggle secrets in.
 */
export function buildClaudeChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = { SHELL: CHILD_SHELL };
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && isAllowedEnvName(k)) out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) {
    if (!isAllowedEnvName(k)) throw new Error(`refusing to pass non-allowlisted env var ${k} to claude`);
    out[k] = v;
  }
  return out;
}
