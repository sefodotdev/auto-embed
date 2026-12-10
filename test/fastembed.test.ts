import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutoEmbedError, ExitCode } from "../src/errors.js";

const { init } = vi.hoisted(() => ({ init: vi.fn() }));

vi.mock("fastembed", () => ({
  EmbeddingModel: {
    AllMiniLML6V2: "fast-all-MiniLM-L6-v2",
    BGEBaseEN: "fast-bge-base-en",
    BGEBaseENV15: "fast-bge-base-en-v1.5",
    BGESmallEN: "fast-bge-small-en",
    BGESmallENV15: "fast-bge-small-en-v1.5",
    BGESmallZH: "fast-bge-small-zh-v1.5",
    MLE5Large: "fast-multilingual-e5-large",
    CUSTOM: "custom",
  },
  FlagEmbedding: { init },
}));

import {
  fastembedProvider,
  resolveEmbeddingModel,
  resolveModelCacheDir,
} from "../src/providers/fastembed.js";

beforeEach(() => {
  init.mockReset();
});

async function* singleBatch(): AsyncGenerator<number[][]> {
  yield [[0.1, 0.2, 0.3]];
}

describe("fastembed local provider", () => {
  it("resolves canonical model names to fastembed's EmbeddingModel values", () => {
    const embeddingModel = {
      BGESmallENV15: "fast-bge-small-en-v1.5",
      BGEBaseENV15: "fast-bge-base-en-v1.5",
      AllMiniLML6V2: "fast-all-MiniLM-L6-v2",
      MLE5Large: "fast-multilingual-e5-large",
    };
    expect(resolveEmbeddingModel("BAAI/bge-small-en-v1.5", embeddingModel)).toBe(
      "fast-bge-small-en-v1.5",
    );
    expect(resolveEmbeddingModel("BAAI/bge-base-en-v1.5", embeddingModel)).toBe(
      "fast-bge-base-en-v1.5",
    );
    expect(resolveEmbeddingModel("sentence-transformers/all-MiniLM-L6-v2", embeddingModel)).toBe(
      "fast-all-MiniLM-L6-v2",
    );
    expect(resolveEmbeddingModel("intfloat/multilingual-e5-large", embeddingModel)).toBe(
      "fast-multilingual-e5-large",
    );
  });

  it("reports the models it supports when the name is unknown", () => {
    try {
      resolveEmbeddingModel("nope/nope", {});
      expect.unreachable();
    } catch (err) {
      const error = err as AutoEmbedError;
      expect(error).toBeInstanceOf(AutoEmbedError);
      expect(error.exitCode).toBe(ExitCode.UserConfig);
      expect(error.hint).toContain("BAAI/bge-small-en-v1.5");
    }
  });

  it("reports when fastembed no longer exports the mapped enum value", () => {
    expect(() => resolveEmbeddingModel("BAAI/bge-small-en-v1.5", { BGESmallENV15: "renamed" })).toThrow(
      /dropped support for "fast-bge-small-en-v1\.5"/,
    );
  });

  it("initializes fastembed with the resolved enum value and returns vectors", async () => {
    init.mockResolvedValue({ embed: () => singleBatch() });
    const result = await fastembedProvider.embed(["hello"]);
    expect(init).toHaveBeenCalledWith({
      model: "fast-bge-small-en-v1.5",
      maxLength: 512,
      cacheDir: resolveModelCacheDir(),
    });
    expect(result.vectors).toEqual([[0.1, 0.2, 0.3]]);
  });

  it("maps a failed model download to an AutoEmbedError naming the model and a remedy", async () => {
    init.mockRejectedValue(new Error("TAR_BAD_ARCHIVE: Unrecognized archive format"));
    const error = await fastembedProvider
      .embed(["hello"], { model: "BAAI/bge-base-en-v1.5" })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(AutoEmbedError);
    const autoEmbedError = error as AutoEmbedError;
    expect(autoEmbedError.exitCode).toBe(ExitCode.ProviderApi);
    expect(autoEmbedError.message).toContain("BAAI/bge-base-en-v1.5");
    expect(autoEmbedError.message).toContain("TAR_BAD_ARCHIVE");
    expect(autoEmbedError.hint).toMatch(/Hugging Face hub/i);
    expect(autoEmbedError.hint).toMatch(/HF_ENDPOINT/);
  });

  it("does not cache a failed initialization", async () => {
    init.mockRejectedValueOnce(new Error("network down"));
    init.mockResolvedValue({ embed: () => singleBatch() });

    await expect(
      fastembedProvider.embed(["first"], { model: "BAAI/bge-small-en" }),
    ).rejects.toThrow(AutoEmbedError);
    await expect(
      fastembedProvider.embed(["second"], { model: "BAAI/bge-small-en" }),
    ).resolves.toBeDefined();
    expect(init).toHaveBeenCalledTimes(2);
  });

  it("registers dimensions for every local model the provider documents", () => {
    expect(fastembedProvider.dimensions("BAAI/bge-small-en-v1.5")).toBe(384);
    expect(fastembedProvider.dimensions("BAAI/bge-base-en-v1.5")).toBe(768);
    expect(fastembedProvider.dimensions("BAAI/bge-small-en")).toBe(384);
    expect(fastembedProvider.dimensions("BAAI/bge-base-en")).toBe(768);
    expect(fastembedProvider.dimensions("sentence-transformers/all-MiniLM-L6-v2")).toBe(384);
    expect(fastembedProvider.dimensions("intfloat/multilingual-e5-large")).toBe(1024);
  });
});

describe("local model cache directory", () => {
  it("defaults to a user-level XDG cache instead of the working directory", () => {
    expect(resolveModelCacheDir({ XDG_CACHE_HOME: "/var/cache/user" })).toBe(
      path.join(path.resolve("/var/cache/user"), "auto-embed"),
    );
  });

  it("honours HF_HOME for people who already manage Hugging Face models", () => {
    expect(resolveModelCacheDir({ HF_HOME: "/models/huggingface" })).toBe(
      path.join(path.resolve("/models/huggingface"), "auto-embed"),
    );
  });

  it("lets a project pin its own cache, resolving relative paths against the cwd", () => {
    expect(
      resolveModelCacheDir({
        AUTO_EMBED_CACHE_DIR: ".cache/model",
        HF_HOME: "/models/huggingface",
        XDG_CACHE_HOME: "/var/cache/user",
      }),
    ).toBe(path.resolve(".cache/model"));
    expect(resolveModelCacheDir({ AUTO_EMBED_CACHE_DIR: "/srv/pinned" })).toBe(
      path.resolve("/srv/pinned"),
    );
  });
});
