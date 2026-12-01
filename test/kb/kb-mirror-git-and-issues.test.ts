import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syncKbWithEmbedder } from "../../src/kb/kb-sync.js";
import { createFakeEmbedder } from "./fake-embedder.js";
import { makeTempConfig, writeFiles } from "./kb-test-helpers.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

describe("git source", () => {
  it("clones shallowly, then fetches and re-indexes only changed files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "aoa-git-"));
    git(repo, "init", "-q", "-b", "main");
    writeFiles(repo, { "README.md": "# Repo\nhello\n", "src/a.ts": "export const a = 1;\n" });
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    const cfg = makeTempConfig([{ type: "git", name: "repo", url: `file://${repo}` }]);
    const embedder = createFakeEmbedder();
    expect((await syncKbWithEmbedder(cfg, embedder)).sources[0]).toMatchObject({ files: 2, indexed: 2 });

    writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
    git(repo, "commit", "-q", "-am", "change");
    expect((await syncKbWithEmbedder(cfg, embedder)).sources[0]).toMatchObject({ files: 2, indexed: 1, removed: 0 });
    expect(readFileSync(join(cfg.kbDir, "repo/src/a.ts"), "utf8")).toContain("a = 2");
  });
});

describe("issues source", () => {
  const originalPath = process.env.PATH;
  afterEach(() => { process.env.PATH = originalPath; });

  it("writes one markdown file per closed issue across labels via gh", async () => {
    const bin = mkdtempSync(join(tmpdir(), "aoa-gh-"));
    const log = join(bin, "calls.log");
    const issues = [
      { number: 7, title: "Cart total negative", body: "Coupon makes total < 0", labels: [{ name: "bug" }], closedAt: "2026-01-01T00:00:00Z", url: "https://github.com/o/r/issues/7" },
    ];
    // Fake gh: logs argv and prints the fixture for either label.
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$@" >> '${log}'\ncat <<'JSON'\n${JSON.stringify(issues)}\nJSON\n`);
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}:${originalPath}`;

    const cfg = makeTempConfig([{ type: "issues", name: "bugs", repo: "o/r", labels: ["bug", "bug-confirmed"], limit: 50 }]);
    const report = await syncKbWithEmbedder(cfg, createFakeEmbedder());
    expect(report.sources[0]).toMatchObject({ files: 1, indexed: 1 });
    const md = readFileSync(join(cfg.kbDir, "bugs/issue-7.md"), "utf8");
    expect(md).toContain("# #7: Cart total negative");
    expect(md).toContain("https://github.com/o/r/issues/7");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("issue list -R o/r --state closed --limit 50 --json number,title,body,labels,closedAt,url --label bug");
    expect(calls).toContain("--label bug-confirmed");
  });
});
