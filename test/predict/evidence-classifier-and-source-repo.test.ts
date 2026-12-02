import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoFromGitUrl, sourceRepo, sourcesMirroringRepo } from "../../src/kb/kb-source-repo.js";
import { citedPaths, citesOutsideEvidence, evidenceClassifier, type EvidenceContext } from "../../src/predict-evidence-classifier.js";
import type { KbSource } from "../../src/types.js";
import { writeFiles } from "../kb/kb-test-helpers.js";

const sources: KbSource[] = [
  { type: "git", name: "backend", url: "https://github.com/acme/backend.git" },
  { type: "git", name: "web", url: "git@github.com:acme/web.git" },
  { type: "local", name: "specs", path: "/unused" },
  { type: "issues", name: "bugs", repo: "acme/backend", labels: ["bug"], limit: 5 },
];

const kbDir = mkdtempSync(join(tmpdir(), "aoa-evidence-"));
writeFiles(kbDir, {
  "backend/src/api/orders.ts": "x",
  "backend/src/routes/orders.ts": "x",
  "backend/src/db/stock.ts": "x",
  "web/src/api/orders.ts": "x",
  "specs/orders.md": "x",
  "bugs/issue-12.md": "x",
});
const ctx: EvidenceContext = { changedFiles: ["src/api/orders.ts", "src/routes/orders.ts"], prRepo: "acme/backend", sources, kbDir };
const classify = evidenceClassifier(ctx);
const outside = (entry: string) => citesOutsideEvidence([entry], classify);

describe("KB source to repo mapping", () => {
  it("derives owner/name from git URLs, prefers an explicit repo, ignores issue sources", () => {
    expect(repoFromGitUrl("https://github.com/acme/web.git")).toBe("acme/web");
    expect(repoFromGitUrl("git@github.com:acme/web.git")).toBe("acme/web");
    expect(repoFromGitUrl("ssh://git@gitlab.example.com/group/acme/web/")).toBe("acme/web");
    expect(repoFromGitUrl("file:///tmp/x")).toBe("tmp/x");
    expect(repoFromGitUrl("web")).toBeUndefined();
    expect(sourceRepo({ type: "local", name: "l", path: "/p", repo: "acme/web" })).toBe("acme/web");
    expect(sourceRepo({ type: "local", name: "l", path: "/p" })).toBeUndefined();
    expect(sourceRepo(sources[3]!)).toBeUndefined();
    expect([...sourcesMirroringRepo(sources, "ACME/Backend")]).toEqual(["backend"]);
  });
});

describe("citation parsing", () => {
  it("extracts paths from the common citation formats and ignores free text", () => {
    expect(citedPaths("src/routes/orders.ts:42")).toEqual(["src/routes/orders.ts"]);
    expect(citedPaths("`src/routes/orders.ts:10-20`")).toEqual(["src/routes/orders.ts"]);
    expect(citedPaths("src/routes/orders.ts L42")).toEqual(["src/routes/orders.ts"]);
    expect(citedPaths("src/routes/orders.ts lines 10-20")).toEqual(["src/routes/orders.ts"]);
    expect(citedPaths("src/routes/orders.ts, line 42")).toEqual(["src/routes/orders.ts"]);
    expect(citedPaths("specs/orders.md#L5-L9")).toEqual(["specs/orders.md"]);
    expect(citedPaths("orders.ts:42")).toEqual(["orders.ts"]);
    expect(citedPaths("src/routes/orders.ts:42 and web/src/api/orders.ts:3")).toEqual(["src/routes/orders.ts", "web/src/api/orders.ts"]);
    expect(citedPaths("the diff")).toEqual([]);
    expect(citedPaths("Incident #12")).toEqual([]);
    expect(citedPaths("see v1.2 release, 10-20")).toEqual([]);
  });
});

describe("evidence classification", () => {
  it("does not count changed files in any citation format as outside evidence", () => {
    for (const e of ["src/routes/orders.ts L42", "src/routes/orders.ts lines 10-20", "src/routes/orders.ts, line 42", "orders.ts:42", "routes/orders.ts:7", "backend/src/routes/orders.ts:3"]) {
      expect(outside(e), e).toBe(false);
    }
  });

  it("counts free text and unresolvable paths as no evidence", () => {
    for (const e of ["the diff", "Incident #12", "src/nowhere/ghost.ts:3", "web/src/ghost.ts:1", "see v1.2 release"]) expect(outside(e), e).toBe(false);
    expect(classify("src/nowhere/ghost.ts")).toBe("unresolved");
  });

  it("treats the same path in another repo's source as a consumer outside the PR", () => {
    expect(classify("web/src/api/orders.ts")).toBe("outside");
    expect(classify("backend/src/api/orders.ts")).toBe("in-diff");
    expect(outside("web/src/api/orders.ts:12")).toBe(true);
  });

  it("accepts KB files, unchanged repo-relative files and past incidents as outside", () => {
    expect(outside("specs/orders.md, line 4")).toBe(true);
    expect(outside("src/db/stock.ts L10")).toBe(true); // unchanged file of the PR repo's mirror
    expect(outside("bugs/issue-12.md")).toBe(true);
    expect(outside("src/routes/orders.ts:42 and specs/orders.md:3")).toBe(true);
  });

  it("never counts paths with .. as outside", () => {
    for (const e of ["../../../etc/hosts", "web/../backend/src/db/stock.ts", "specs/../specs/orders.md:1", `${kbDir}/../x/specs/orders.md`]) {
      expect(outside(e), e).toBe(false);
    }
  });

  it("resolves absolute citations under the KB mirror, in its configured and resolved spellings", () => {
    expect(outside(`${kbDir}/web/src/api/orders.ts:2`)).toBe(true); // same path as the changed file, other repo
    expect(outside(`${kbDir}/specs/orders.md:1`)).toBe(true);
    expect(outside(`${realpathSync(kbDir)}/specs/orders.md, line 1`)).toBe(true);
    expect(outside(`${kbDir}/backend/src/api/orders.ts:2`)).toBe(false); // the changed file in the PR repo's mirror
    expect(outside("/etc/hosts")).toBe(false);
    expect(outside("~/elsewhere/specs/orders.md")).toBe(false);
  });

  it("fails closed for local sources without repo, including docs sub-folders", () => {
    const dir = mkdtempSync(join(tmpdir(), "aoa-evidence-local-"));
    writeFiles(dir, { "shop/src/api/orders.ts": "x", "shop/src/db/stock.ts": "x", "contracts/api-contract.md": "x", "contracts/other.md": "x", "partner/src/api/orders.ts": "x" });
    const local = evidenceClassifier({
      changedFiles: ["src/api/orders.ts", "docs/api-contract.md"],
      prRepo: "acme/shop",
      sources: [
        { type: "local", name: "shop", path: "/unused" },
        { type: "local", name: "contracts", path: "/unused" },
        { type: "local", name: "partner", path: "/unused", repo: "acme/partner" },
      ],
      kbDir: dir,
    });
    expect(local("shop/src/api/orders.ts")).toBe("in-diff");
    expect(local("contracts/api-contract.md")).toBe("in-diff");
    expect(local("api-contract.md")).toBe("in-diff");
    expect(local("shop/src/db/stock.ts")).toBe("outside");
    expect(local("contracts/other.md")).toBe("outside");
    expect(local("partner/src/api/orders.ts")).toBe("outside"); // local source of a known other repo
  });

  it("finds nothing outside when there is no KB mirror", () => {
    const noKb = evidenceClassifier({ ...ctx, kbDir: undefined });
    expect(citesOutsideEvidence(["web/src/api/orders.ts:12", "specs/orders.md"], noKb)).toBe(false);
  });
});
