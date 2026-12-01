import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deployedOrigins, listArtifactFiles, prepareProbeCommand, probeEnv, verifyAllowedTools, verifyDisallowedTools,
} from "../../src/llm/verify-sandbox.js";

const services = [
  { name: "api", deployedUrl: "https://api.example.com/v1", integratesWith: [] },
  { name: "web", deployedUrl: "https://api.example.com/web", integratesWith: [] },
  { name: "local", deployedUrl: "http://localhost:3000", integratesWith: [] },
];

describe("verify sandbox", () => {
  it("allows only the probe prefix and safe Playwright tools; denies RCE/file tools", () => {
    const allow = verifyAllowedTools("/opt/aoa/dist/verify-http-probe-cli.js");
    expect(allow[0]).toBe("Bash(node /opt/aoa/dist/verify-http-probe-cli.js:*)");
    expect(allow.filter((t) => t.startsWith("Bash"))).toHaveLength(1);
    expect(allow).toContain("mcp__playwright__browser_navigate");
    expect(allow).not.toContain("mcp__playwright__browser_run_code_unsafe");
    expect(allow).not.toContain("mcp__playwright__browser_file_upload");
    expect(allow.some((t) => t.includes("*") && !t.startsWith("Bash("))).toBe(false);
    expect(verifyDisallowedTools()).toEqual([
      "mcp__playwright__browser_run_code_unsafe", "mcp__playwright__browser_file_upload", "mcp__playwright__browser_drop",
    ]);
  });

  it("derives unique origins and the probe env", () => {
    expect(deployedOrigins(services)).toEqual(["https://api.example.com", "http://localhost:3000"]);
    const env = probeEnv(services, "/art/1");
    expect(JSON.parse(env.AOA_ALLOWED_ORIGINS!)).toEqual({ api: "https://api.example.com/v1", web: "https://api.example.com/web", local: "http://localhost:3000" });
    expect(env.AOA_ARTIFACT_DIR).toBe("/art/1");
  });

  it("uses a shell-safe path as is and symlinks a path with spaces", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "aoa-sbx-")));
    const safe = join(root, "probe.js");
    writeFileSync(safe, "");
    expect(prepareProbeCommand(safe).path).toBe(safe);

    const spaced = join(root, "my dir", "probe.js");
    mkdirSync(join(root, "my dir"));
    writeFileSync(spaced, "");
    const cmd = prepareProbeCommand(spaced);
    expect(cmd.path).toMatch(/^[A-Za-z0-9_./-]+$/);
    expect(lstatSync(cmd.path).isSymbolicLink()).toBe(true);
    expect(realpathSync(cmd.path)).toBe(spaced);
    cmd.cleanup();
    expect(existsSync(cmd.path)).toBe(false);

    expect(() => prepareProbeCommand(join(root, "missing.js"))).toThrow(/pnpm build/);
  });

  it("lists probe files from the manifest plus every file in the Playwright output dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "aoa-art-"));
    mkdirSync(join(dir, "playwright", "shots"), { recursive: true });
    writeFileSync(join(dir, "probe-001.json"), "{}");
    writeFileSync(join(dir, "probe-002.json"), "{}");
    // Not in the manifest: a forged probe file is never listed.
    writeFileSync(join(dir, "probe-007.json"), "{\"forged\":true}");
    writeFileSync(join(dir, "notes.txt"), "");
    writeFileSync(
      join(dir, "manifest.jsonl"),
      ['{"file":"probe-002.json"}', '{"file":"probe-001.json"}', '{"file":"probe-002.json"}', '{"file":"../etc/passwd"}', '{"file":"probe-009.json"}', "{torn"].join("\n"),
    );
    writeFileSync(join(dir, "playwright", "shots", "page.png"), "");
    writeFileSync(join(dir, "playwright", "snapshot.md"), "");
    expect(listArtifactFiles(dir)).toEqual(["probe-002.json", "probe-001.json", "playwright/shots/page.png", "playwright/snapshot.md"]);
    expect(listArtifactFiles(join(dir, "nope"))).toEqual([]);
  });
});
