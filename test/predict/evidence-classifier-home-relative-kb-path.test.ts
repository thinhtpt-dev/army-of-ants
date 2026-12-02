import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { citesOutsideEvidence, evidenceClassifier } from "../../src/predict-evidence-classifier.js";
import { writeFiles } from "../kb/kb-test-helpers.js";

// The KB lives under a fake home so the `~/...` spelling of the mirror can be tested.
const fake = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (orig) => ({ ...(await orig<typeof import("node:os")>()), homedir: () => fake.home }));

describe("citations of the KB mirror spelled with ~", () => {
  it("strips the ~ form of the KB dir before classifying", () => {
    const kbDir = join(realpathSync(mkdtempSync(join(tmpdir(), "aoa-home-"))), ".army-of-ants", "kb");
    fake.home = dirname(dirname(kbDir));
    writeFiles(kbDir, { "web/src/checkout.ts": "x", "backend/src/api/orders.ts": "x" });
    const classify = evidenceClassifier({
      changedFiles: ["src/api/orders.ts"],
      prRepo: "acme/backend",
      sources: [
        { type: "git", name: "backend", url: "https://github.com/acme/backend.git" },
        { type: "git", name: "web", url: "https://github.com/acme/web.git" },
      ],
      kbDir,
    });
    expect(citesOutsideEvidence(["~/.army-of-ants/kb/web/src/checkout.ts:1"], classify)).toBe(true);
    expect(citesOutsideEvidence(["~/.army-of-ants/kb/backend/src/api/orders.ts:1"], classify)).toBe(false);
  });
});
