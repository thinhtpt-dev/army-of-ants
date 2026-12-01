/** Parses the JSON envelope printed by `claude -p --output-format json`. */

export interface ClaudeEnvelope {
  /** Structured payload: `structured_output` when present, else JSON parsed from `result`. */
  payload: unknown;
  /** Set when no JSON payload could be extracted; counts as an invalid answer (retryable). */
  payloadError?: string;
  isError: boolean;
  resultText: string;
  costUsd?: number;
  durationMs?: number;
}

/** Extracts a JSON value from free text: whole text, a ```json fence, or the outermost {...}. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const candidates: string[] = [trimmed];
  const fence = /```(?:json)?\s*\n([\s\S]*?)\n?```/i.exec(trimmed);
  if (fence?.[1]) candidates.push(fence[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  throw new Error(`no JSON object found in model result: ${trimmed.slice(0, 200)}`);
}

/** Throws only when stdout itself is not the CLI envelope (a hard failure, not retryable). */
export function parseClaudeEnvelope(stdout: string): ClaudeEnvelope {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim());
  } catch {
    throw new Error(`claude did not print a JSON envelope: ${stdout.trim().slice(0, 300) || "<empty>"}`);
  }
  // Some CLI versions print an array of events in json mode; the last "result" event is the envelope.
  if (Array.isArray(raw)) raw = [...raw].reverse().find((e) => isObj(e) && e.type === "result") ?? raw.at(-1);
  if (!isObj(raw)) throw new Error("claude JSON envelope is not an object");
  const resultText = typeof raw.result === "string" ? raw.result : "";
  const env: ClaudeEnvelope = {
    payload: undefined,
    isError: raw.is_error === true || (typeof raw.subtype === "string" && raw.subtype.startsWith("error")),
    resultText,
    costUsd: typeof raw.total_cost_usd === "number" ? raw.total_cost_usd : undefined,
    durationMs: typeof raw.duration_ms === "number" ? raw.duration_ms : undefined,
  };
  if (raw.structured_output !== undefined && raw.structured_output !== null) {
    env.payload = raw.structured_output;
  } else {
    try {
      env.payload = extractJson(resultText);
    } catch (e) {
      env.payloadError = (e as Error).message;
    }
  }
  return env;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
