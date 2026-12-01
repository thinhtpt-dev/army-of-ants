// CONTRACT STUB — owned by the KB sub-agent. Keep the exported signature.
import type { ResolvedConfig } from "../types.js";
export interface SyncReport { sources: { name: string; files: number; indexed: number; removed: number; skipped: number }[]; durationMs: number }
export async function syncKb(_cfg: ResolvedConfig): Promise<SyncReport> { throw new Error("not implemented"); }
