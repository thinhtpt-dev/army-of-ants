/**
 * Embedding abstraction. The default implementation runs a sentence-embedding
 * model in-process via @huggingface/transformers; tests inject a fake Embedder.
 */
export interface Embedder {
  /** Identifies the vector space; changing it forces a full re-index. */
  readonly model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

export const DEFAULT_EMBED_MODEL = "Xenova/bge-small-en-v1.5";
const BATCH_SIZE = 16;
/** bge truncates at 512 tokens anyway; cap characters so tokenization stays cheap on minified lines. */
const MAX_EMBED_CHARS = 4000;

type FeatureExtractor = (
  texts: string[],
  opts: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: ArrayLike<number>; dims: number[] }>;

const pipelineCache = new Map<string, Promise<FeatureExtractor>>();

function loadExtractor(model: string): Promise<FeatureExtractor> {
  let cached = pipelineCache.get(model);
  if (!cached) {
    cached = (async () => {
      const { pipeline } = await import("@huggingface/transformers");
      const extractor = await pipeline("feature-extraction", model, { dtype: "fp32" });
      return extractor as unknown as FeatureExtractor; // narrowed to the call shape we use; output validated below
    })();
    // Drop failed loads so a later call can retry (e.g. after a network blip).
    cached.catch(() => pipelineCache.delete(model));
    pipelineCache.set(model, cached);
  }
  return cached;
}

export function createTransformersEmbedder(model = process.env.AOA_EMBED_MODEL || DEFAULT_EMBED_MODEL): Embedder {
  return {
    model,
    async embed(texts: string[]): Promise<Float32Array[]> {
      if (texts.length === 0) return [];
      const extractor = await loadExtractor(model);
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += BATCH_SIZE) {
        const batch = texts.slice(i, i + BATCH_SIZE).map((t) => t.slice(0, MAX_EMBED_CHARS));
        const tensor = await extractor(batch, { pooling: "mean", normalize: true });
        const [rows, dims] = tensor.dims;
        if (tensor.dims.length !== 2 || rows !== batch.length || !dims) {
          throw new Error(`Unexpected embedding shape [${tensor.dims.join(",")}] for batch of ${batch.length}`);
        }
        const data = Float32Array.from(tensor.data);
        for (let r = 0; r < rows; r++) out.push(data.slice(r * dims, (r + 1) * dims));
      }
      return out;
    },
  };
}

let defaultEmbedder: Embedder | undefined;
/** Process-wide default embedder (model resolved from AOA_EMBED_MODEL at first use). */
export function getDefaultEmbedder(): Embedder {
  defaultEmbedder ??= createTransformersEmbedder();
  return defaultEmbedder;
}
