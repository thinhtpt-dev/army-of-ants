// CONTRACT STUB — owned by the KB sub-agent. Keep the exported signature.
import type { KbHit, ResolvedConfig } from "../types.js";
/** Hybrid search: vector top-k merged with keyword (FTS) hits. Returns [] when the KB DB does not exist. */
export async function searchKb(_cfg: ResolvedConfig, _query: string, _k: number): Promise<KbHit[]> { throw new Error("not implemented"); }
