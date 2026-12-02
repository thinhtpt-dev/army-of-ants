/**
 * Argument and environment parsing for the verify HTTP probe. The verifier model
 * controls every argument, so everything is validated here: only http(s) URLs on
 * the configured service origins, no `@file` style arguments, JSON bodies only.
 */

export const PROBE_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export type ProbeMethod = (typeof PROBE_METHODS)[number];

export interface ProbeEnv {
  /** service name -> deployedUrl, in config order (first = default service). */
  services: Array<{ name: string; baseUrl: string }>;
  allowedOrigins: Set<string>;
  artifactDir: string;
}

export interface ProbeRequest {
  method: ProbeMethod;
  url: URL;
  headers: Record<string, string>;
  /** Raw JSON text, already validated with JSON.parse. */
  jsonBody?: string;
  /** Copies of the request to send (1-MAX_PROBE_REPEAT). */
  repeat: number;
  /** Send the copies concurrently instead of one after another. */
  parallel: boolean;
}

export const MAX_PROBE_REPEAT = 20;

export class ProbeUsageError extends Error {}

export const PROBE_USAGE =
  "usage: node <probe> <METHOD> <path-or-absolute-url> [--service <name>] [--header \"K: V\"]... [--json '<inline JSON>'] [--repeat N] [--parallel]";

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Reads AOA_ALLOWED_ORIGINS (JSON map service -> deployedUrl) and AOA_ARTIFACT_DIR. */
export function readProbeEnv(env: NodeJS.ProcessEnv): ProbeEnv {
  const rawMap = env.AOA_ALLOWED_ORIGINS;
  const artifactDir = env.AOA_ARTIFACT_DIR;
  if (!rawMap || !artifactDir) throw new ProbeUsageError("AOA_ALLOWED_ORIGINS and AOA_ARTIFACT_DIR must be set (the probe only runs under aoa verify)");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMap);
  } catch {
    throw new ProbeUsageError("AOA_ALLOWED_ORIGINS is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ProbeUsageError("AOA_ALLOWED_ORIGINS must be a JSON object");
  const services: ProbeEnv["services"] = [];
  const allowedOrigins = new Set<string>();
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") throw new ProbeUsageError(`AOA_ALLOWED_ORIGINS.${name} must be a URL string`);
    const u = parseHttpUrl(value);
    services.push({ name, baseUrl: value });
    allowedOrigins.add(u.origin);
  }
  if (!services.length) throw new ProbeUsageError("AOA_ALLOWED_ORIGINS has no services");
  return { services, allowedOrigins, artifactDir };
}

function parseHttpUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ProbeUsageError(`not a valid URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ProbeUsageError(`only http(s) URLs are allowed, got ${u.protocol}`);
  if (u.username || u.password) throw new ProbeUsageError("URLs with embedded credentials are not allowed");
  return u;
}

/** Throws unless `url` is http(s) on one of the configured origins. */
export function assertAllowedUrl(url: URL, allowed: Set<string>): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ProbeUsageError(`only http(s) URLs are allowed, got ${url.protocol}`);
  if (!allowed.has(url.origin)) throw new ProbeUsageError(`origin ${url.origin} is not a configured service (allowed: ${[...allowed].join(", ")})`);
}

/** Relative targets ("/api/x?y=1") are appended to the service's deployedUrl, keeping its base path. */
export function resolveTarget(target: string, serviceName: string | undefined, env: ProbeEnv): URL {
  let url: URL;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) {
    url = parseHttpUrl(target);
  } else {
    if (!target.startsWith("/") || target.startsWith("//")) throw new ProbeUsageError(`relative targets must start with a single "/": ${target}`);
    const svc = serviceName === undefined ? env.services[0]! : env.services.find((s) => s.name === serviceName);
    if (!svc) throw new ProbeUsageError(`unknown service "${serviceName}" (known: ${env.services.map((s) => s.name).join(", ")})`);
    url = parseHttpUrl(`${svc.baseUrl.replace(/\/+$/, "")}${target}`);
  }
  assertAllowedUrl(url, env.allowedOrigins);
  return url;
}

/** Parses probe argv (after `node <probe>`). */
export function parseProbeArgs(argv: string[], env: ProbeEnv): ProbeRequest {
  const bad = argv.find((a) => a.startsWith("@"));
  if (bad !== undefined) throw new ProbeUsageError(`arguments starting with "@" are not allowed: ${bad}`);
  const [methodRaw, target, ...rest] = argv;
  if (!methodRaw || !target) throw new ProbeUsageError(PROBE_USAGE);
  const method = methodRaw.toUpperCase() as ProbeMethod;
  if (!PROBE_METHODS.includes(method)) throw new ProbeUsageError(`unsupported method ${methodRaw} (use one of ${PROBE_METHODS.join(", ")})`);

  let service: string | undefined;
  let jsonBody: string | undefined;
  let repeat = 1;
  let parallel = false;
  const headers: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]!;
    if (flag === "--parallel") {
      parallel = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined) throw new ProbeUsageError(`missing value for ${flag}\n${PROBE_USAGE}`);
    i++;
    if (flag === "--service") service = value;
    else if (flag === "--header") {
      const idx = value.indexOf(":");
      const name = idx > 0 ? value.slice(0, idx).trim() : "";
      if (!HEADER_NAME.test(name)) throw new ProbeUsageError(`invalid header "${value}" (expected "Name: value")`);
      headers[name] = value.slice(idx + 1).trim();
    } else if (flag === "--json") {
      try {
        JSON.parse(value);
      } catch {
        throw new ProbeUsageError("--json value is not valid JSON");
      }
      jsonBody = value;
    } else if (flag === "--repeat") {
      repeat = /^\d+$/.test(value) ? Number(value) : NaN;
      if (!(repeat >= 1 && repeat <= MAX_PROBE_REPEAT)) throw new ProbeUsageError(`--repeat must be an integer from 1 to ${MAX_PROBE_REPEAT}, got ${value}`);
    } else throw new ProbeUsageError(`unknown option ${flag}\n${PROBE_USAGE}`);
  }
  if (jsonBody !== undefined && (method === "GET" || method === "HEAD")) throw new ProbeUsageError(`${method} requests cannot carry a body`);
  if (parallel && repeat < 2) throw new ProbeUsageError("--parallel needs --repeat N with N >= 2");
  if (jsonBody !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) headers["Content-Type"] = "application/json";
  return { method, url: resolveTarget(target, service, env), headers, jsonBody, repeat, parallel };
}
