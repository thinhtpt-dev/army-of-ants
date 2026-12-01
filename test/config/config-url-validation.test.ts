import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { deployedUrlProblem, gitUrlCredentialProblem } from "../../src/url-credential-checks.js";

/** Writes a minimal config with one service and one git KB source. */
function writeConfig(deployedUrl: string, gitUrl: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aoa-cfg-"));
  const file = join(dir, "army-of-ants.yml");
  writeFileSync(file, [
    "services:",
    "  - name: api",
    `    deployedUrl: "${deployedUrl}"`,
    "kb:",
    "  sources:",
    `    - { type: git, name: payments, url: "${gitUrl}" }`,
  ].join("\n"));
  return file;
}

const GOOD_GIT = "https://github.com/my-org/payments.git";
const GOOD_URL = "https://api.staging.example.com";

describe("config URL validation", () => {
  it("loads clean http(s) deployedUrls and credential-free git URLs", () => {
    for (const git of [GOOD_GIT, "git@github.com:my-org/payments.git", "ssh://git@github.com/my-org/payments.git", "file:///srv/repo"]) {
      expect(loadConfig(writeConfig(GOOD_URL, git)).kb.sources[0]).toMatchObject({ url: git });
    }
    expect(loadConfig(writeConfig("http://localhost:3000", GOOD_GIT)).services[0]!.deployedUrl).toBe("http://localhost:3000");
  });

  it("rejects credentials in git source URLs and points at gh auth / a credential helper", () => {
    for (const git of [
      "https://x-access-token:ghp_secret@github.com/my-org/payments.git",
      "https://ghp_secret@github.com/my-org/payments.git",
      "ssh://git:hunter2@github.com/my-org/payments.git",
    ]) {
      expect(() => loadConfig(writeConfig(GOOD_URL, git))).toThrow(/git source url contains credentials[\s\S]*gh auth setup-git/);
    }
  });

  it("rejects deployedUrls with credentials or a non-http(s) scheme", () => {
    expect(() => loadConfig(writeConfig("https://user:pass@staging.example.com", GOOD_GIT))).toThrow(/deployedUrl must not contain credentials/);
    expect(() => loadConfig(writeConfig("ftp://staging.example.com", GOOD_GIT))).toThrow(/deployedUrl must be http\(s\)/);
    expect(() => loadConfig(writeConfig("not a url", GOOD_GIT))).toThrow(/deployedUrl is not a valid URL/);
  });

  it("classifies URLs without config files too", () => {
    expect(gitUrlCredentialProblem("https://token@example.com/r.git")).toMatch(/credentials/);
    expect(gitUrlCredentialProblem("git@example.com:r.git")).toBeUndefined();
    expect(deployedUrlProblem("https://example.com/base")).toBeUndefined();
  });
});
