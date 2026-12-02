import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

/** Writes a minimal config with one service plus the given extra YAML lines. */
function writeConfig(extra: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "aoa-cfg-"));
  const file = join(dir, "army-of-ants.yml");
  writeFileSync(file, ["services:", "  - name: api", '    deployedUrl: "https://api.staging.example.com"', ...extra].join("\n"));
  return file;
}

describe("issues.repo config", () => {
  it("is optional: absent means each PR's own repo", () => {
    expect(loadConfig(writeConfig([])).issues).toBeUndefined();
    expect(loadConfig(writeConfig(["issues: {}"])).issues).toEqual({});
  });

  it("accepts an owner/name slug", () => {
    for (const repo of ["my-org/bug.tracker_1", "My-Org2/.github", "o/r..x"]) {
      expect(loadConfig(writeConfig(["issues:", `  repo: "${repo}"`])).issues).toEqual({ repo });
    }
  });

  it("rejects anything that is not owner/name", () => {
    for (const repo of [
      "bugs", "my-org/bugs/extra", "https://github.com/my-org/bugs", "my-org/", "my org/bugs", "",
      "my_org/bugs", "my.org/bugs", "my-org/.", "my-org/..", "my-org/bu gs", "my-org/bugs!",
    ]) {
      expect(() => loadConfig(writeConfig(["issues:", `  repo: "${repo}"`]))).toThrow(/issues.repo must be owner\/name/);
    }
  });
});
