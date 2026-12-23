import { randomUUID } from "node:crypto";
import type {
  FileTransferDescriptor,
  HermesGenerateImageInput,
  HermesGenerateImageResult,
  HermesGenerateVideoInput,
  HermesGenerateVideoResult,
} from "@contexcgi/protocol";
import {
  readCustomProviders,
  type CustomProviderConfig,
} from "./custom-providers.js";

/**
 * Bridge-side image & video generation client for Routstr / routstr-rs nodes.
 *
 * - Images: `POST {baseUrl}/images/generations` (JSON only, no `aspect_ratio`
 *   on routstr-rs nodes). Handles both `b64_json` and `url` responses, persists
 *   each image into `FileTransferRegistry`, and returns descriptors.
 * - Videos: routstr-rs async flow (`POST /videos/quote` -> `POST /videos` with
 *   `Idempotency-Key` -> poll `GET /videos/{id}` every 5s until `completed` or
 *   `refunded` -> `GET /videos/{id}/content`), persists the MP4 into
 *   `FileTransferRegistry`, and returns its descriptor.
 */

export type RoutstrMediaConfig = {
  /** Optional direct routstr-rs node base URL (e.g. "https://api.routstr.com/v1"). */
  nodeUrl?: string;
  /** Optional prepaid `sk-` API key for the direct routstr-rs node. */
  apiKey?: string;
  /** Poll interval in ms for video generation (default 5000). */
  videoPollIntervalMs?: number;
  /** Hard timeout in ms for video generation (default 1800000 = 30 min). */
  videoTimeoutMs?: number;
};

export type MediaFileStore = {
  storeBuffer(input: {
    filename: string;
    bytes: Buffer;
    mimeType: string;
    description?: string;
    metadata?: Record<string, unknown>;
  }): Promise<FileTransferDescriptor>;
};

export type ResolvedMediaEndpoint = {
  name: string;
  slug: string;
  baseUrl: string;
  apiKey?: string;
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null;

const DEFAULT_VIDEO_POLL_MS = 5_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 1_800_000;
const DEFAULT_IMAGE_TIMEOUT_MS = 300_000;

/**
 * Resolve which HTTP endpoint + API key should handle an image or video
 * generation request.
 *
 * Precedence:
 * 1. Explicit `provider` matching `"routstr-node"` / `"custom:routstr-node"` -> `mediaConfig`
 * 2. Explicit `provider` matching a configured `custom_providers` entry in config.yaml
 * 3. For video: `mediaConfig.nodeUrl` if set, else a custom provider with an `sk-` key
 * 4. For image: first custom provider whose name/url mentions `routstr`, else `mediaConfig`,
 *    else first custom provider with a `baseUrl`.
 */
export function resolveMediaEndpoint(
  hermesHome: string,
  mediaConfig: RoutstrMediaConfig | undefined,
  kind: "image" | "video",
  requestedProvider?: string,
): ResolvedMediaEndpoint {
  const custom = readCustomProviders(hermesHome).filter((p) =>
    Boolean(p.baseUrl),
  );
  const directNode: ResolvedMediaEndpoint | null = mediaConfig?.nodeUrl
    ? {
        name: "Routstr Node (direct)",
        slug: "routstr-node",
        baseUrl: normalizeV1BaseUrl(mediaConfig.nodeUrl),
        apiKey: mediaConfig.apiKey,
      }
    : null;

  const toResolved = (p: CustomProviderConfig): ResolvedMediaEndpoint => ({
    name: p.name,
    slug: `custom:${p.name}`,
    baseUrl: normalizeV1BaseUrl(p.baseUrl),
    apiKey: p.apiKey && p.apiKey !== "not-needed" ? p.apiKey : undefined,
  });

  if (requestedProvider?.trim()) {
    const req = requestedProvider.trim().toLowerCase();
    if (
      directNode &&
      (req === "routstr-node" ||
        req === "custom:routstr-node" ||
        req === directNode.name.toLowerCase())
    ) {
      return directNode;
    }
    const stripped = req.startsWith("custom:") ? req.slice(7) : req;
    const match = custom.find(
      (p) =>
        p.name.toLowerCase() === stripped ||
        `custom:${p.name.toLowerCase()}` === req ||
        p.baseUrl.toLowerCase() === stripped,
    );
    if (match) return toResolved(match);
  }

  if (kind === "video") {
    if (directNode) return directNode;
    const skCustom = custom.find((p) => p.apiKey?.startsWith("sk-"));
    if (skCustom) return toResolved(skCustom);
    const routstrCustom = custom.find(
      (p) =>
        p.name.toLowerCase().includes("routstr") ||
        p.baseUrl.toLowerCase().includes("routstr"),
    );
    if (routstrCustom) return toResolved(routstrCustom);
    throw new Error(
      "Video generation requires a direct routstr-rs provider node with a prepaid sk- key. Set HERMES_ROUTSTR_NODE_URL and HERMES_ROUTSTR_API_KEY (or add a custom_provider with an sk- key).",
    );
  }

  // Image generation: prefer Routstr custom provider (works through routstrd :8008 too),
  // then direct node, then any custom provider.
  const routstrCustom = custom.find(
    (p) =>
      p.name.toLowerCase().includes("routstr") ||
      p.baseUrl.toLowerCase().includes("routstr"),
  );
  if (routstrCustom) return toResolved(routstrCustom);
  if (directNode) return directNode;
  if (custom[0]) return toResolved(custom[0]);
  throw new Error(
    "Image generation requires a configured Routstr or OpenAI-compatible provider (custom_providers in config.yaml or HERMES_ROUTSTR_NODE_URL).",
  );
}

export function normalizeV1BaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/\/v1$/i.test(trimmed)) return trimmed;
  return `${trimmed}/v1`;
}

function authHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey && apiKey !== "not-needed") {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function mimeToExt(mime: string, fallback: string): string {
  const base = (mime.split(";")[0] ?? "").trim().toLowerCase();
  switch (base) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "video/mp4":
      return "mp4";
    case "video/webm":
      return "webm";
    default:
      return fallback;
  }
}

function sniffImageMime(bytes: Buffer): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/png";
}

function slugPart(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "media"
  );
}

async function readErrorBody(resp: Response): Promise<string> {
  try {
    const text = (await resp.text()).trim();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text) as unknown;
      if (
        isRec(parsed) &&
        isRec(parsed.error) &&
        typeof parsed.error.message === "string"
      ) {
        return parsed.error.message;
      }
      if (isRec(parsed) && typeof parsed.message === "string") {
        return parsed.message;
      }
    } catch {
      // plain text
    }
    return text.slice(0, 300);
  } catch {
    return "";
  }
}

function videoStatusError(status: number, body: string): string {
  const suffix = body ? `: ${body}` : "";
  switch (status) {
    case 400:
      return `Video request rejected (400: missing or malformed Idempotency-Key)${suffix}`;
    case 401:
      return `Video generation unauthorized (401: routstr-rs requires a prepaid sk- key with positive balance; x-cashu is not supported for video)${suffix}`;
    case 402:
      return `Insufficient balance for video generation (402)${suffix}`;
    case 403:
      return `Routstr API key expired (403)${suffix}`;
    case 404:
      return `Video job or endpoint not found (404 — ensure target is a routstr-rs node with video enabled)${suffix}`;
    case 405:
      return `Video endpoint not supported by this proxy (405 — configure a direct routstr-rs node via HERMES_ROUTSTR_NODE_URL)${suffix}`;
    case 409:
      return `Video request conflict (409: price exceeded max_price_msat or content not ready)${suffix}`;
    case 422:
      return `Invalid video parameters (422: check model, seconds, resolution, aspect_ratio, or per-job price limit)${suffix}`;
    case 429:
      return `Too many active video jobs for this account (429)${suffix}`;
    case 503:
      return `Routstr video catalogue or exchange rate unavailable (503)${suffix}`;
    default:
      return `Video generation failed with HTTP ${status}${suffix}`;
  }
}

/**
 * Generate one or more images via `POST {baseUrl}/images/generations` and
 * persist them in `store` so clients can download & render them over ContextVM.
 */
export async function generateRoutstrImage(
  input: HermesGenerateImageInput,
  endpoint: ResolvedMediaEndpoint,
  store: MediaFileStore,
  fetchImpl: typeof fetch = fetch,
): Promise<HermesGenerateImageResult> {
  const n = Math.min(Math.max(Math.trunc(input.n ?? 1), 1), 10);
  // Note: routstr-rs refuses `aspect_ratio` on /v1/images/generations; only
  // send the canonical OpenAI/routstr-rs fields.
  const body: Record<string, unknown> = {
    model: input.model,
    prompt: input.prompt,
    n,
    response_format: "b64_json",
    ...(input.size ? { size: input.size } : {}),
    ...(input.quality ? { quality: input.quality } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_IMAGE_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetchImpl(`${endpoint.baseUrl}/images/generations`, {
      method: "POST",
      headers: {
        ...authHeaders(endpoint.apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!resp.ok) {
    const detail = await readErrorBody(resp);
    throw new Error(
      `Image generation failed (HTTP ${resp.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const costHeader = resp.headers.get("x-routstr-cost-msats");
  const costMsats =
    costHeader && Number.isFinite(Number(costHeader))
      ? Number(costHeader)
      : undefined;

  const payload = (await resp.json()) as unknown;
  if (
    !isRec(payload) ||
    !Array.isArray(payload.data) ||
    payload.data.length === 0
  ) {
    throw new Error("Image generation returned no image data");
  }

  const files: FileTransferDescriptor[] = [];
  let revisedPrompt: string | undefined;
  const stamp = Date.now();
  const promptSlug = slugPart(input.prompt);

  for (const [index, entry] of payload.data.entries()) {
    if (!isRec(entry)) continue;
    if (!revisedPrompt && typeof entry.revised_prompt === "string") {
      revisedPrompt = entry.revised_prompt;
    }

    let bytes: Buffer;
    let mimeType: string;
    if (typeof entry.b64_json === "string" && entry.b64_json.length > 0) {
      bytes = Buffer.from(entry.b64_json, "base64");
      mimeType = sniffImageMime(bytes);
    } else if (typeof entry.url === "string" && entry.url.length > 0) {
      const imgResp = await fetchImpl(entry.url);
      if (!imgResp.ok) {
        throw new Error(
          `Failed to download generated image URL (HTTP ${imgResp.status})`,
        );
      }
      bytes = Buffer.from(await imgResp.arrayBuffer());
      mimeType =
        imgResp.headers.get("content-type")?.split(";")[0]?.trim() ||
        sniffImageMime(bytes);
    } else {
      continue;
    }

    const ext = mimeToExt(mimeType, "png");
    const suffix = payload.data.length > 1 ? `-${index + 1}` : "";
    const filename = `gen-img-${promptSlug}-${stamp}${suffix}.${ext}`;
    const file = await store.storeBuffer({
      filename,
      bytes,
      mimeType,
      description: `Generated image (${input.model}): ${input.prompt.slice(0, 140)}`,
      metadata: {
        generatedBy: "routstr-image",
        model: input.model,
        provider: endpoint.slug,
        prompt: input.prompt,
      },
    });
    files.push(file);
  }

  if (files.length === 0) {
    throw new Error(
      "Image generation response contained neither b64_json nor url",
    );
  }

  return {
    model: input.model,
    provider: endpoint.slug,
    prompt: input.prompt,
    files,
    ...(revisedPrompt ? { revisedPrompt } : {}),
    ...(costMsats !== undefined ? { costMsats } : {}),
  };
}

/**
 * Generate a video via a routstr-rs provider node:
 * 1. Optional `POST /v1/videos/quote` to lock `max_price_msat` if not supplied
 * 2. `POST /v1/videos` with `Idempotency-Key`
 * 3. Poll `GET /v1/videos/{id}` every `pollIntervalMs` until `completed` or `refunded`
 * 4. `GET /v1/videos/{id}/content` -> store MP4 in `FileTransferRegistry`
 */
export async function generateRoutstrVideo(
  input: HermesGenerateVideoInput,
  endpoint: ResolvedMediaEndpoint,
  store: MediaFileStore,
  options: {
    fetchImpl?: typeof fetch;
    pollIntervalMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    onStatus?: (status: string) => void;
  } = {},
): Promise<HermesGenerateVideoResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_VIDEO_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS;

  if (!input.resolution && !input.size) {
    throw new Error(
      "Video generation requires either resolution (e.g. '720p') or size (e.g. '1280x720')",
    );
  }

  // Exact Purchase schema from routstr-rs (`crates/routstr-serve/src/video.rs:93-110`):
  // unknown fields are rejected!
  const purchase: Record<string, unknown> = {
    model: input.model,
    prompt: input.prompt,
    seconds: Math.trunc(input.seconds),
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    ...(input.size ? { size: input.size } : {}),
    ...(typeof input.audio === "boolean" ? { audio: input.audio } : {}),
    ...(typeof input.maxPriceMsat === "number"
      ? { max_price_msat: Math.trunc(input.maxPriceMsat) }
      : {}),
  };

  // Step 1: Best-effort quote to validate params & cap price when caller didn't pass maxPriceMsat
  if (purchase.max_price_msat === undefined) {
    const quoteResp = await fetchImpl(`${endpoint.baseUrl}/videos/quote`, {
      method: "POST",
      headers: {
        ...authHeaders(endpoint.apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(purchase),
      signal: options.signal,
    });
    if (quoteResp.ok) {
      const quote = (await quoteResp.json()) as unknown;
      if (isRec(quote)) {
        if (quote.within_limits === false) {
          throw new Error(
            "Requested video exceeds the node's per-job price limit",
          );
        }
        if (typeof quote.price_msat === "number" && quote.price_msat > 0) {
          purchase.max_price_msat = Math.ceil(quote.price_msat * 1.05);
        }
      }
    } else if (quoteResp.status !== 404) {
      const detail = await readErrorBody(quoteResp);
      throw new Error(videoStatusError(quoteResp.status, detail));
    }
  }

  // Step 2: Create job with a valid 16-128 char [A-Za-z0-9-] Idempotency-Key
  const idempotencyKey = `hermex-${randomUUID()}`;
  const createResp = await fetchImpl(`${endpoint.baseUrl}/videos`, {
    method: "POST",
    headers: {
      ...authHeaders(endpoint.apiKey),
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify(purchase),
    signal: options.signal,
  });
  if (!createResp.ok) {
    const detail = await readErrorBody(createResp);
    throw new Error(videoStatusError(createResp.status, detail));
  }

  let job = (await createResp.json()) as Rec;
  const jobId = typeof job.id === "string" ? job.id : "";
  if (!jobId) {
    throw new Error("Video creation response did not include a job id");
  }

  // Step 3: Poll until completed or refunded
  const deadline = Date.now() + timeoutMs;
  while (job.status !== "completed" && job.status !== "refunded") {
    options.onStatus?.(String(job.status ?? "pending"));
    if (options.signal?.aborted) {
      throw new Error("Video generation aborted");
    }
    if (Date.now() >= deadline) {
      throw new Error(`Video generation timed out (job ${jobId})`);
    }
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, pollIntervalMs);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error("Video generation aborted"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });

    const pollResp = await fetchImpl(`${endpoint.baseUrl}/videos/${jobId}`, {
      method: "GET",
      headers: authHeaders(endpoint.apiKey),
      signal: options.signal,
    });
    if (!pollResp.ok) {
      const detail = await readErrorBody(pollResp);
      throw new Error(videoStatusError(pollResp.status, detail));
    }
    job = (await pollResp.json()) as Rec;
  }

  if (job.status === "refunded") {
    const reason = [
      typeof job.supplier_status === "string" ? job.supplier_status : "",
      typeof job.supplier_message === "string" ? job.supplier_message : "",
      typeof job.media_rejected === "string" ? job.media_rejected : "",
    ]
      .filter(Boolean)
      .join(" — ");
    throw new Error(
      `Video generation failed and was refunded${reason ? `: ${reason}` : ""}`,
    );
  }

  // Step 4: Download MP4 content
  const contentResp = await fetchImpl(
    `${endpoint.baseUrl}/videos/${jobId}/content`,
    {
      method: "GET",
      headers: {
        ...authHeaders(endpoint.apiKey),
        Accept: "video/mp4,application/octet-stream",
      },
      signal: options.signal,
    },
  );
  if (!contentResp.ok) {
    const detail = await readErrorBody(contentResp);
    throw new Error(videoStatusError(contentResp.status, detail));
  }

  const bytes = Buffer.from(await contentResp.arrayBuffer());
  const mimeType =
    contentResp.headers.get("content-type")?.split(";")[0]?.trim() ||
    "video/mp4";
  const ext = mimeToExt(mimeType, "mp4");
  const filename = `gen-vid-${slugPart(input.prompt)}-${Date.now()}.${ext}`;
  const file = await store.storeBuffer({
    filename,
    bytes,
    mimeType,
    description: `Generated video (${input.model}, ${input.seconds}s): ${input.prompt.slice(0, 140)}`,
    metadata: {
      generatedBy: "routstr-video",
      jobId,
      model: input.model,
      provider: endpoint.slug,
      prompt: input.prompt,
      seconds: input.seconds,
      ...(input.resolution ? { resolution: input.resolution } : {}),
      ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    },
  });

  const chargedMsat =
    typeof job.charged_msat === "number" ? job.charged_msat : undefined;

  return {
    jobId,
    model: input.model,
    provider: endpoint.slug,
    prompt: input.prompt,
    seconds: Math.trunc(input.seconds),
    ...(input.resolution ? { resolution: input.resolution } : {}),
    ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
    ...(input.size ? { size: input.size } : {}),
    ...(typeof input.audio === "boolean" ? { audio: input.audio } : {}),
    ...(chargedMsat !== undefined ? { chargedMsat } : {}),
    file,
  };
}
