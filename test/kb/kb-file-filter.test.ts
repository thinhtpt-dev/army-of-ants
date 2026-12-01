import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { globToRegExp, walkIndexableFiles } from "../../src/kb/kb-file-filter.js";
import { writeFiles } from "./kb-test-helpers.js";

describe("globToRegExp", () => {
  it("supports **, *, ? and braces", () => {
    expect(globToRegExp("**/*.md").test("README.md")).toBe(true);
    expect(globToRegExp("**/*.md").test("docs/a/b.md")).toBe(true);
    expect(globToRegExp("docs/*.md").test("docs/a/b.md")).toBe(false);
    expect(globToRegExp("src/**/*.{ts,tsx}").test("src/x/y.tsx")).toBe(true);
    expect(globToRegExp("a?.txt").test("ab.txt")).toBe(true);
  });
});

describe("walkIndexableFiles", () => {
  it("applies default extensions, skip dirs, size cap and binary sniffing", () => {
    const root = mkdtempSync(join(tmpdir(), "aoa-filter-"));
    writeFiles(root, {
      "README.md": "# hi",
      "src/a.ts": "export const a = 1;",
      "image.png": "x",
      "node_modules/x/index.js": "x",
      "dist/out.js": "x",
      "big.txt": "x".repeat(512 * 1024 + 1),
      "bin.json": Buffer.from([0x7b, 0x00, 0x7d]),
    });
    const r = walkIndexableFiles(root);
    expect(r.files).toEqual(["README.md", "src/a.ts"]);
    expect(r.skipped).toBe(2);
  });

  it("restricts to include globs when given", () => {
    const root = mkdtempSync(join(tmpdir(), "aoa-filter-"));
    writeFiles(root, { "docs/a.md": "a", "src/b.ts": "b", "notes.cfg": "c" });
    expect(walkIndexableFiles(root, ["docs/**", "*.cfg"]).files).toEqual(["docs/a.md", "notes.cfg"]);
  });
});
