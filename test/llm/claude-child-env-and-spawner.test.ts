import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildClaudeChildEnv } from "../../src/llm/claude-child-env.js";
import { nodeSpawner, processGroupAlive } from "../../src/llm/process-spawner.js";

describe("buildClaudeChildEnv", () => {
  it("keeps only allowlisted variables", () => {
    const env = buildClaudeChildEnv({
      PATH: "/bin", HOME: "/h", USER: "u", LOGNAME: "u", SHELL: "/bin/zsh", LANG: "C", LC_ALL: "C", TMPDIR: "/t", TERM: "xterm",
      NODE_EXTRA_CA_CERTS: "/ca.pem", CLAUDE_CONFIG_DIR: "/c", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", AOA_X: "1",
      GH_TOKEN: "ghp", GITHUB_TOKEN: "ghs", AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b", GOOGLE_APPLICATION_CREDENTIALS: "/g.json",
      NPM_TOKEN: "n", NODE_OPTIONS: "--require /evil.js", SSH_AUTH_SOCK: "/s", HTTPS_PROXY: "http://p", OPENAI_API_KEY: "o",
    });
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_API_KEY", "AOA_X", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "HOME", "HTTPS_PROXY", "LANG", "LC_ALL", "LOGNAME",
      "NODE_EXTRA_CA_CERTS", "PATH", "SHELL", "TERM", "TMPDIR", "USER",
    ]);
  });

  it("applies allowlisted extras and refuses others", () => {
    expect(buildClaudeChildEnv({ PATH: "/bin" }, { AOA_ARTIFACT_DIR: "/a" })).toEqual({ SHELL: "/bin/sh", PATH: "/bin", AOA_ARTIFACT_DIR: "/a" });
    expect(() => buildClaudeChildEnv({}, { GH_TOKEN: "x" })).toThrow(/non-allowlisted/);
  });
});

describe("nodeSpawner", () => {
  it("passes exactly the given env", async () => {
    const r = await nodeSpawner({ bin: "/usr/bin/env", args: [], input: "", timeoutMs: 5_000, env: { ONLY_ME: "1" } });
    expect(r.stdout.trim()).toBe("ONLY_ME=1");
  });

  it("kills the whole process group on timeout, not just the leader", async () => {
    // A unique duration identifies the grandchild; a leader-only kill would orphan it.
    const marker = "sleep 37.4242";
    const run = nodeSpawner({ bin: "/bin/sh", args: ["-c", `${marker} & wait`], input: "", timeoutMs: 500, env: { PATH: "/bin:/usr/bin" } });
    await expect(run).rejects.toThrow(/timed out after 500ms/);
    await new Promise((r) => setTimeout(r, 200));
    const left = execFileSync("/bin/sh", ["-c", `pgrep -f '^${marker}$' || true`], { encoding: "utf8" }).trim();
    expect(left).toBe("");
  });
});

describe("nodeSpawner after a normal exit", () => {
  it("terminates stragglers left in the process group by the leader", async () => {
    // The leader prints its pid (= the group id) and exits at once, leaving a backgrounded sleep in its group.
    const r = await nodeSpawner({
      bin: "/bin/sh", args: ["-c", "sleep 41.4242 >/dev/null 2>&1 & echo $$"], input: "", timeoutMs: 5_000, env: { PATH: "/bin:/usr/bin" },
    });
    const pgid = Number(r.stdout.trim());
    expect(pgid).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 300));
    expect(processGroupAlive(pgid)).toBe(false);
  });
});

describe("child shell and proxies", () => {
  it("forces /bin/sh and keeps proxy variables", () => {
    const env = buildClaudeChildEnv({ SHELL: "/bin/zsh", HTTPS_PROXY: "http://proxy:3128", GH_TOKEN: "x" });
    expect(env.SHELL).toBe("/bin/sh");
    expect(env.HTTPS_PROXY).toBe("http://proxy:3128");
    expect(env).not.toHaveProperty("GH_TOKEN");
  });
});
