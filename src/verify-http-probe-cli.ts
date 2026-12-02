/**
 * HTTP probe used by the `aoa verify` agent instead of curl. It is the only
 * command the verifier may run in Bash: it talks only to the configured service
 * origins and records every exchange in the artifact directory.
 *
 *   node dist/verify-http-probe-cli.js <METHOD> <path-or-url> [--service <name>] [--header "K: V"]... [--json '<JSON>'] [--repeat N] [--parallel]
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { executeProbe, formatExchange, saveExchange, type FetchFn } from "./probe/http-probe-execute.js";
import { executeRepeated, formatRepeated } from "./probe/http-probe-repeat.js";
import { parseProbeArgs, ProbeUsageError, readProbeEnv } from "./probe/http-probe-request.js";

/** Returns the process exit code; split out so tests can run it with a fake fetch. */
export async function runProbeCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  out: (s: string) => void,
  fetchFn: FetchFn = fetch,
): Promise<number> {
  try {
    const probeEnv = readProbeEnv(env);
    const req = parseProbeArgs(argv, probeEnv);
    if (req.repeat > 1) {
      const outcomes = await executeRepeated(req, probeEnv.allowedOrigins, probeEnv.artifactDir, fetchFn);
      out(`${formatRepeated(req, outcomes)}\n`);
      return outcomes.every((o) => o.ok) ? 0 : 1;
    }
    const exchange = await executeProbe(req, probeEnv.allowedOrigins, fetchFn);
    const saved = saveExchange(probeEnv.artifactDir, exchange);
    out(`${formatExchange(exchange, saved)}\n`);
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    out(`${e instanceof ProbeUsageError ? "probe rejected" : "probe failed"}: ${msg}\n`);
    return e instanceof ProbeUsageError ? 2 : 1;
  }
}

/** True when run as a script (also via the symlink verify creates for paths with spaces). */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

const isMain = isMainModule();
if (isMain) {
  runProbeCli(process.argv.slice(2), process.env, (s) => process.stdout.write(s)).then((code) => {
    process.exitCode = code;
  });
}
