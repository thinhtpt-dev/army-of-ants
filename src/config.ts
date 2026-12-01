/** Loads and resolves army-of-ants.yml into absolute paths. */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse } from "yaml";
import { ConfigSchema, type ResolvedConfig } from "./types.js";

export const DEFAULT_CONFIG_FILE = "army-of-ants.yml";

export function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

export function loadConfig(file = DEFAULT_CONFIG_FILE): ResolvedConfig {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`Config not found: ${path}. Create ${DEFAULT_CONFIG_FILE} (see README).`);
  const parsed = ConfigSchema.safeParse(parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`Invalid config ${path}:\n${parsed.error.message}`);
  const configDir = dirname(path);
  const home = resolve(configDir, expandHome(parsed.data.home ?? "~/.army-of-ants"));
  const sources = parsed.data.kb.sources.map((s) =>
    s.type === "local" ? { ...s, path: resolve(configDir, expandHome(s.path)) } : s,
  );
  // A bin with a path separator is a path (relative to the config dir); a bare name is looked up on PATH.
  const bin = parsed.data.claude.bin;
  const claude = { ...parsed.data.claude, bin: bin.includes("/") ? resolve(configDir, expandHome(bin)) : bin };
  return {
    ...parsed.data,
    claude,
    kb: { sources },
    home,
    kbDir: join(home, "kb"),
    dbPath: join(home, "kb.db"),
    configDir,
  };
}
