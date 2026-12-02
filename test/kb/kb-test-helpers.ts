/** Temp-dir config builder shared by KB tests. */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KbSource, ResolvedConfig } from "../../src/types.js";

export function makeTempConfig(sources: KbSource[], root = mkdtempSync(join(tmpdir(), "aoa-kb-"))): ResolvedConfig {
  const home = join(root, "home");
  return {
    services: [{ name: "api", deployedUrl: "http://localhost:4001", integratesWith: [] }],
    kb: { sources },
    predict: { maxBugs: 8, topK: 12, maxObvious: 2 },
    claude: { bin: "claude", timeoutMs: 600_000 },
    home,
    kbDir: join(home, "kb"),
    dbPath: join(home, "kb.db"),
    configDir: root,
  };
}

export function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

export function numberedLines(n: number, prefix = "line"): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n") + "\n";
}
