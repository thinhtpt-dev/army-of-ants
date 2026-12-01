import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { searchKbWithEmbedder } from "../../src/kb/kb-search.js";
import { syncKbWithEmbedder } from "../../src/kb/kb-sync.js";
import { createFakeEmbedder } from "./fake-embedder.js";
import { makeTempConfig, writeFiles } from "./kb-test-helpers.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", encoding: "utf8" });

describe("deconfigured KB sources", () => {
  it("deletes mirrors (and stray entries) no longer configured and drops their index rows", async () => {
    const src = mkdtempSync(join(tmpdir(), "aoa-src-"));
    writeFiles(src, { "secret.md": "# Private\nthe coupon rules of the private repo\n" });
    const root = mkdtempSync(join(tmpdir(), "aoa-kb-"));
    const embedder = createFakeEmbedder();
    const cfg = makeTempConfig([{ type: "local", name: "private", path: src }, { type: "local", name: "kept", path: src }], root);
    await syncKbWithEmbedder(cfg, embedder);
    expect(existsSync(join(cfg.kbDir, "private/secret.md"))).toBe(true);
    mkdirSync(join(cfg.kbDir, "leftover"));
    writeFileSync(join(cfg.kbDir, "leftover", "x.md"), "x");

    const trimmed = makeTempConfig([{ type: "local", name: "kept", path: src }], root);
    await syncKbWithEmbedder(trimmed, embedder);
    expect(existsSync(join(cfg.kbDir, "private"))).toBe(false);
    expect(existsSync(join(cfg.kbDir, "leftover"))).toBe(false);
    expect(existsSync(join(cfg.kbDir, "kept/secret.md"))).toBe(true);
    const hits = await searchKbWithEmbedder(trimmed, "coupon private", 10, embedder);
    expect(hits.map((h) => h.source)).toEqual(hits.map(() => "kept"));
  });
});

describe("git mirror whose origin holds credentials", () => {
  it("re-clones it so no credential stays in .git/config", async () => {
    const repo = mkdtempSync(join(tmpdir(), "aoa-git-"));
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, { "README.md": "# Repo\n" });
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const url = `file://${repo}`;
    const cfg = makeTempConfig([{ type: "git", name: "repo", url }]);
    const embedder = createFakeEmbedder();
    await syncKbWithEmbedder(cfg, embedder);

    // Simulate a mirror cloned by an older aoa from a URL with a token.
    const mirror = join(cfg.kbDir, "repo");
    git(mirror, "remote", "set-url", "origin", "https://x-access-token:ghp_leaked@example.invalid/r.git");
    await syncKbWithEmbedder(cfg, embedder);
    expect(readFileSync(join(mirror, ".git/config"), "utf8")).not.toContain("ghp_leaked");
    expect(git(mirror, "remote", "get-url", "origin").trim()).toBe(url);
    expect(existsSync(join(mirror, "README.md"))).toBe(true);
  });
});
