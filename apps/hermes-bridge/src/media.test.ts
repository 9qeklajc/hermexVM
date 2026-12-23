import { describe, expect, it, vi } from "vitest";
import {
  normalizeModelCapabilities,
  probeEndpointModels,
} from "./custom-providers.js";
import {
  generateRoutstrImage,
  generateRoutstrVideo,
  resolveMediaEndpoint,
  type MediaFileStore,
} from "./media.js";
import type { FileTransferDescriptor } from "@contexcgi/protocol";

function makeFakeStore(): MediaFileStore & {
  saved: Array<{ filename: string; mimeType: string; bytes: Buffer }>;
} {
  const saved: Array<{ filename: string; mimeType: string; bytes: Buffer }> =
    [];
  return {
    saved,
    async storeBuffer(input): Promise<FileTransferDescriptor> {
      saved.push({
        filename: input.filename,
        mimeType: input.mimeType,
        bytes: input.bytes,
      });
      return {
        id: input.filename,
        name: input.filename,
        filename: input.filename,
        sizeBytes: input.bytes.byteLength,
        sha256: "a".repeat(64),
        mimeType: input.mimeType,
        category: input.mimeType.startsWith("video/") ? "video" : "image",
        createdAt: new Date().toISOString(),
        metadata: input.metadata,
      };
    },
  };
}

describe("normalizeModelCapabilities", () => {
  it("detects routstr-rs video cards with video_price_book_msat", () => {
    const caps = normalizeModelCapabilities({
      id: "google/veo-3",
      architecture: {
        modality: "text->video",
        input_modalities: ["text"],
        output_modalities: ["video"],
      },
      video_price_book_msat: {
        durations: [4, 8],
        resolutions: ["720p", "1080p"],
        aspect_ratios: ["16:9", "9:16"],
        audio: "optional",
        quote_required: false,
      },
    });
    expect(caps.videoGeneration).toBe(true);
    expect(caps.chat).toBeUndefined();
    expect(caps.video).toEqual({
      durations: [4, 8],
      resolutions: ["720p", "1080p"],
      aspectRatios: ["16:9", "9:16"],
      audio: "optional",
      quoteRequired: false,
    });
  });

  it("detects image generation models across routstr-rs and routstrd shapes", () => {
    const caps = normalizeModelCapabilities({
      id: "gpt-image-1",
      sats_pricing: { image_output: 90 },
      image_price_book_msat: {
        sizes: ["1024x1024", "1536x1024"],
        qualities: ["low", "medium", "high"],
        default_size: "1024x1024",
        default_quality: "medium",
        max_images: 4,
      },
    });
    expect(caps.imageGeneration).toBe(true);
    expect(caps.chat).toBeUndefined();
    expect(caps.image).toEqual({
      sizes: ["1024x1024", "1536x1024"],
      qualities: ["low", "medium", "high"],
      defaultSize: "1024x1024",
      defaultQuality: "medium",
      maxImages: 4,
    });
  });

  it("extracts reasoning efforts and vision from chat models", () => {
    const caps = normalizeModelCapabilities({
      id: "claude-opus-5.5",
      architecture: {
        modality: "text+image->text",
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
      },
      reasoning: {
        mandatory: false,
        effort_map: { low: "low", medium: "medium", high: "high" },
      },
      sats_pricing: { prompt: 0.001, completion: 0.005 },
    });
    expect(caps.chat).toBe(true);
    expect(caps.vision).toBe(true);
    expect(caps.reasoning).toBe(true);
    expect(caps.reasoningMandatory).toBe(false);
    expect(caps.supportedEfforts).toEqual(["low", "medium", "high"]);
  });
});

describe("probeEndpointModels", () => {
  it("merges /v1/models, /v1/videos/models, and routstrd /models?all=true", async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "glm-5.3-flash",
                reasoning: { supported_efforts: ["low", "medium", "high"] },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.endsWith("/v1/videos/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "google/veo-3",
                video_price_book_msat: {
                  durations: [4, 8],
                  resolutions: ["720p"],
                  audio: "none",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.endsWith("/models?all=true")) {
        return new Response(
          JSON.stringify({
            output: {
              models: [
                {
                  id: "gpt-image-1",
                  image_price_book_msat: { sizes: ["1024x1024"] },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const result = await probeEndpointModels(
      "http://localhost:8008/v1",
      "sk-test",
      mockFetch as unknown as typeof fetch,
    );
    expect(result?.models).toEqual([
      "glm-5.3-flash",
      "google/veo-3",
      "gpt-image-1",
    ]);
    expect(result?.capabilities["glm-5.3-flash"]?.supportedEfforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(result?.capabilities["google/veo-3"]?.videoGeneration).toBe(true);
    expect(result?.capabilities["gpt-image-1"]?.imageGeneration).toBe(true);
  });

  it("gives up on an endpoint that stalls after its headers", async () => {
    vi.useFakeTimers();
    try {
      const stalled = async (_url: unknown, init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start: (body) =>
              init?.signal?.addEventListener("abort", () =>
                body.error(new Error("aborted")),
              ),
          }),
        );
      const settled = vi.fn();
      void probeEndpointModels(
        "http://localhost:8008/v1",
        undefined,
        stalled as typeof fetch,
      ).then(settled);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toHaveBeenCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("generateRoutstrImage", () => {
  it("posts JSON to /images/generations and stores decoded PNG in registry", async () => {
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
    ]);
    const store = makeFakeStore();
    const mockFetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe("http://localhost:8008/v1/images/generations");
        const parsed = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        expect(parsed).toMatchObject({
          model: "gpt-image-1",
          prompt: "a glowing lighthouse",
          n: 1,
          size: "1024x1024",
          response_format: "b64_json",
        });
        expect(parsed.aspect_ratio).toBeUndefined();
        return new Response(
          JSON.stringify({
            data: [{ b64_json: pngBytes.toString("base64") }],
          }),
          {
            status: 200,
            headers: { "x-routstr-cost-msats": "42000" },
          },
        );
      },
    );

    const res = await generateRoutstrImage(
      {
        prompt: "a glowing lighthouse",
        model: "gpt-image-1",
        size: "1024x1024",
      },
      {
        name: "Routstr",
        slug: "custom:Routstr",
        baseUrl: "http://localhost:8008/v1",
      },
      store,
      mockFetch as unknown as typeof fetch,
    );

    expect(res.files).toHaveLength(1);
    expect(res.files[0]?.mimeType).toBe("image/png");
    expect(res.costMsats).toBe(42000);
    expect(store.saved[0]?.bytes.equals(pngBytes)).toBe(true);
  });
});

describe("generateRoutstrVideo", () => {
  it("quotes, creates with Idempotency-Key, polls, and downloads MP4", async () => {
    const mp4Bytes = Buffer.from("ftypmp42-fake-video-bytes");
    const store = makeFakeStore();
    let pollCount = 0;

    const mockFetch = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        const s = String(url);
        if (s.endsWith("/v1/videos/quote")) {
          return new Response(
            JSON.stringify({ price_msat: 100000, within_limits: true }),
            { status: 200 },
          );
        }
        if (s.endsWith("/v1/videos") && init?.method === "POST") {
          const headers = init.headers as Record<string, string>;
          expect(headers["Idempotency-Key"]).toMatch(/^[A-Za-z0-9-]{16,128}$/);
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          expect(body.max_price_msat).toBe(105000);
          return new Response(
            JSON.stringify({ id: "deadbeef".repeat(8), status: "pending" }),
            { status: 202 },
          );
        }
        if (s.endsWith(`/v1/videos/${"deadbeef".repeat(8)}`)) {
          pollCount += 1;
          return new Response(
            JSON.stringify({
              id: "deadbeef".repeat(8),
              status: pollCount >= 1 ? "completed" : "pending",
              charged_msat: 99000,
            }),
            { status: 200 },
          );
        }
        if (s.endsWith(`/v1/videos/${"deadbeef".repeat(8)}/content`)) {
          return new Response(mp4Bytes, {
            status: 200,
            headers: { "content-type": "video/mp4" },
          });
        }
        return new Response("", { status: 404 });
      },
    );

    const res = await generateRoutstrVideo(
      {
        prompt: "a blue ball rolls",
        model: "google/veo-3",
        seconds: 4,
        resolution: "720p",
        aspectRatio: "16:9",
      },
      {
        name: "Routstr Node",
        slug: "routstr-node",
        baseUrl: "https://node.example/v1",
        apiKey: "sk-live-test",
      },
      store,
      {
        fetchImpl: mockFetch as unknown as typeof fetch,
        pollIntervalMs: 1,
        timeoutMs: 5000,
      },
    );

    expect(res.jobId).toBe("deadbeef".repeat(8));
    expect(res.chargedMsat).toBe(99000);
    expect(res.file.mimeType).toBe("video/mp4");
    expect(store.saved[0]?.bytes.equals(mp4Bytes)).toBe(true);
  });

  it("surfaces refunded status with supplier message", async () => {
    const store = makeFakeStore();
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s.endsWith("/v1/videos/quote")) {
        return new Response(JSON.stringify({ price_msat: 50000 }), {
          status: 200,
        });
      }
      if (s.endsWith("/v1/videos")) {
        return new Response(
          JSON.stringify({
            id: "abcd".repeat(16),
            status: "refunded",
            supplier_message: "content policy",
          }),
          { status: 200 },
        );
      }
      return new Response("", { status: 404 });
    });

    await expect(
      generateRoutstrVideo(
        {
          prompt: "blocked prompt",
          model: "google/veo-3",
          seconds: 4,
          resolution: "720p",
        },
        {
          name: "Routstr Node",
          slug: "routstr-node",
          baseUrl: "https://node.example/v1",
          apiKey: "sk-live-test",
        },
        store,
        {
          fetchImpl: mockFetch as unknown as typeof fetch,
          pollIntervalMs: 1,
        },
      ),
    ).rejects.toThrow(/refunded.*content policy/i);
  });

  it("resolves direct routstr-rs node for video when configured", () => {
    const ep = resolveMediaEndpoint(
      "/nonexistent-home",
      { nodeUrl: "https://node.example", apiKey: "sk-123" },
      "video",
    );
    expect(ep.baseUrl).toBe("https://node.example/v1");
    expect(ep.apiKey).toBe("sk-123");
  });
});
