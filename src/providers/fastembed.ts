import os from "node:os";
import path from "node:path";
import { AutoEmbedError, ExitCode } from "../errors.js";
import { MODEL_DIMENSIONS } from "../config/schema.js";
import { log } from "../log.js";
import {
  acquireModelCacheLock,
  isModelCacheReady,
  recordModelCacheReady,
} from "./model-cache-lock.js";
import { EmbedResult, EmbeddingProvider } from "./types.js";

interface FlagEmbeddingInstance {
  embed(texts: string[], batchSize?: number): AsyncIterable<number[][] | Float32Array[]>;
}

interface FastembedModule {
  FlagEmbedding: {
    init(opts: { model: string; maxLength?: number; cacheDir?: string }): Promise<FlagEmbeddingInstance>;
  };
  EmbeddingModel: Record<string, string>;
}

/** Explicit override so a project can pin its own cache directory. */
export const CACHE_DIR_ENV = "AUTO_EMBED_CACHE_DIR";

/**
 * Resolve the one cache directory the local provider downloads into.
 *
 * Without an override this is a user-level cache shared by every working
 * directory: `$XDG_CACHE_HOME/auto-embed` (or `~/.cache/auto-embed`). When the
 * user already manages Hugging Face models via `HF_HOME`, weights go under
 * `$HF_HOME/auto-embed` so that setup keeps working. `AUTO_EMBED_CACHE_DIR`
 * wins over both and accepts a relative path (resolved against the working
 * directory) for projects that want the cache checked in or kept local.
 */
export function resolveModelCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env[CACHE_DIR_ENV]?.trim();
  if (explicit) return path.resolve(explicit);
  const hfHome = env.HF_HOME?.trim();
  if (hfHome) return path.join(path.resolve(hfHome), "auto-embed");
  const cacheHome = env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache");
  return path.join(path.resolve(cacheHome), "auto-embed");
}

/** Map our canonical model names to fastembed's EmbeddingModel enum values. */
const MODEL_MAP: Record<string, string> = {
  "BAAI/bge-small-en-v1.5": "fast-bge-small-en-v1.5",
  "BAAI/bge-base-en-v1.5": "fast-bge-base-en-v1.5",
  "BAAI/bge-small-en": "fast-bge-small-en",
  "BAAI/bge-base-en": "fast-bge-base-en",
  "sentence-transformers/all-MiniLM-L6-v2": "fast-all-MiniLM-L6-v2",
  "intfloat/multilingual-e5-large": "fast-multilingual-e5-large",
};

const cache = new Map<string, Promise<FlagEmbeddingInstance>>();

function fastembedKeyFor(modelName: string): string {
  const fastembedKey = MODEL_MAP[modelName];
  if (!fastembedKey) {
    throw new AutoEmbedError(
      `fastembed has no built-in for model "${modelName}".`,
      ExitCode.UserConfig,
      `Supported: ${Object.keys(MODEL_MAP).join(", ")}.`,
    );
  }
  return fastembedKey;
}

/**
 * Resolve a canonical model name to the value fastembed currently exports.
 * The enum has kept these values across v2 and v3, but we look them up instead
 * of assuming so a future rename fails with a clear message.
 */
export function resolveEmbeddingModel(
  modelName: string,
  embeddingModel: Record<string, string>,
): string {
  const fastembedKey = fastembedKeyFor(modelName);
  const enumValue = Object.values(embeddingModel).find((v) => v === fastembedKey);
  if (!enumValue) {
    throw new AutoEmbedError(
      `fastembed dropped support for "${fastembedKey}". Pick another model.`,
      ExitCode.ProviderApi,
    );
  }
  return enumValue;
}

/**
 * fastembed 3 downloads weights from the Hugging Face hub, so a failed first
 * run is usually a network or mirror problem (fastembed 2 surfaced it as a
 * cryptic `TAR_BAD_ARCHIVE` because it decompressed an error page).
 */
export function localModelError(modelName: string, err: unknown): AutoEmbedError {
  const detail = err instanceof Error ? err.message : String(err);
  return new AutoEmbedError(
    `Could not prepare the local embedding model "${modelName}": ${detail}`,
    ExitCode.ProviderApi,
    "The model weights are downloaded from the Hugging Face hub on first use. " +
      "Check your network or point HF_ENDPOINT at a reachable mirror, then retry. " +
      `Cached weights live in ${resolveModelCacheDir()} (set ${CACHE_DIR_ENV} to override).`,
  );
}

/**
 * Initialise one model without letting two processes download it at once.
 *
 * The shared cache is one directory per user, so a first-use run from a second
 * project can download the same weights into the same place at the same time.
 * fastembed writes a fixed `<file>.part` and renames it, so the loser of that
 * race dies on ENOENT with a message that means nothing to a user. A writer
 * lock beside the model directory serialises the download; a process whose
 * cache is already complete skips the lock and touches no network.
 */
async function initializeModel(
  mod: FastembedModule,
  modelName: string,
  fastembedKey: string,
  enumValue: string,
): Promise<FlagEmbeddingInstance> {
  const cacheDir = resolveModelCacheDir();
  const init = () => mod.FlagEmbedding.init({ model: enumValue, maxLength: 512, cacheDir });

  if (await isModelCacheReady(cacheDir, fastembedKey)) return init();

  const lock = await acquireModelCacheLock(cacheDir, fastembedKey, {
    onWait: () => log.debug(`waiting for another process to finish downloading ${modelName}`),
  });
  try {
    const model = await init();
    await recordModelCacheReady(cacheDir, fastembedKey, modelName);
    return model;
  } finally {
    await lock.release();
  }
}

async function getModel(modelName: string): Promise<FlagEmbeddingInstance> {
  const fastembedKey = fastembedKeyFor(modelName);
  const existing = cache.get(fastembedKey);
  if (existing) return existing;

  const promise = (async () => {
    let mod: FastembedModule;
    try {
      mod = (await import("fastembed")) as unknown as FastembedModule;
    } catch (err) {
      throw new AutoEmbedError(
        `Failed to load fastembed: ${(err as Error).message}`,
        ExitCode.ProviderApi,
        "Reinstall dependencies with `bun install` or `npm install`.",
      );
    }
    const enumValue = resolveEmbeddingModel(modelName, mod.EmbeddingModel);
    try {
      return await initializeModel(mod, modelName, fastembedKey, enumValue);
    } catch (err) {
      throw localModelError(modelName, err);
    }
  })();

  cache.set(fastembedKey, promise);
  try {
    return await promise;
  } catch (err) {
    cache.delete(fastembedKey);
    throw err;
  }
}

class FastembedProvider implements EmbeddingProvider {
  readonly name = "local";
  readonly defaultModel = "BAAI/bge-small-en-v1.5";
  readonly defaultBatchSize = 32;

  async embed(texts: string[], opts: { model?: string } = {}): Promise<EmbedResult> {
    if (texts.length === 0) {
      return { vectors: [], usage: { promptTokens: 0, totalTokens: 0 } };
    }
    const model = await getModel(opts.model ?? this.defaultModel);
    const vectors: number[][] = [];
    try {
      for await (const batch of model.embed(texts, texts.length)) {
        for (const vec of batch) {
          vectors.push(Array.isArray(vec) ? vec : Array.from(vec));
        }
      }
    } catch (err) {
      throw new AutoEmbedError(
        `fastembed failed: ${(err as Error).message}`,
        ExitCode.ProviderApi,
      );
    }
    return {
      vectors,
      usage: { promptTokens: 0, totalTokens: 0 },
    };
  }

  dimensions(model: string): number {
    const dim = MODEL_DIMENSIONS[model];
    if (!dim) {
      throw new AutoEmbedError(
        `Unknown dimensions for fastembed model "${model}".`,
        ExitCode.UserConfig,
        "Add the model to MODEL_DIMENSIONS in src/config/schema.ts.",
      );
    }
    return dim;
  }
}

export const fastembedProvider = new FastembedProvider();
