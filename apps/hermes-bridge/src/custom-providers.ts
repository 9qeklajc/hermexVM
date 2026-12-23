import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  HermesImageModelInfo,
  HermesModelCapabilities,
  HermesVideoModelInfo,
} from "@contexcgi/protocol";

/**
 * Reads `custom_providers` from a Hermes profile's config.yaml and fetches the
 * full model list + normalized capabilities from each provider's OpenAI /
 * Routstr endpoints.
 *
 * Handles all four Routstr surfaces:
 * - routstr-rs provider node: `/v1/models` + `/v1/videos/models`
 * - TS `routstrd` (localhost:8008): `/models?all=true` (full catalog beyond the
 *   curated routstr21 subset returned by `/v1/models`) + `/v1/models`
 * - Rust `routstrd-client` (localhost:8009): `/v1/models`
 * - Python `routstr-core` & generic OpenAI-compatible endpoints: `/v1/models`
 *
 * Probing is best-effort: if an endpoint is offline or slow, it falls back to
 * the single configured model and the picker still works. No probe is allowed
 * to block the picker open for more than `PROBE_TIMEOUT_MS`.
 */

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CONCURRENCY = 4;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null;

function readYaml(path: string): Rec {
  try {
    const parsed = parseYaml(readFileSync(path, "utf8")) as unknown;
    return isRec(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export type RawCustomProvider = {
  name?: string;
  base_url?: string;
  api_key?: string;
  model?: string;
};

export type CustomProviderConfig = {
  name: string;
  baseUrl: string;
  apiKey?: string;
  configuredModel: string;
};

export type CustomProviderModels = {
  /** The provider name as configured (e.g. "Routstr (localhost:8008)"). */
  name: string;
  /** The base URL (e.g. "http://localhost:8008/v1"). */
  baseUrl: string;
  /** The configured default model (fallback if probing fails). */
  configuredModel: string;
  /** All models discovered at /v1/models (+ /v1/videos/models + /models?all=true). */
  models: string[];
  /** Per-model normalized capabilities derived from provider metadata. */
  capabilities: Record<string, HermesModelCapabilities>;
};

export function readCustomProviders(
  hermesHome: string,
): CustomProviderConfig[] {
  const config = readYaml(join(hermesHome, "config.yaml"));
  const raw = config.custom_providers;
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRec).map((p): CustomProviderConfig => {
    const rp = p as RawCustomProvider;
    const configuredModel =
      typeof rp.model === "string" && rp.model.trim() ? rp.model.trim() : "";
    const baseUrl =
      typeof rp.base_url === "string"
        ? rp.base_url.trim().replace(/\/+$/, "")
        : "";
    const apiKey =
      typeof rp.api_key === "string" && rp.api_key.trim()
        ? rp.api_key.trim()
        : undefined;
    return {
      name:
        (typeof rp.name === "string" && rp.name.trim()) || baseUrl || "custom",
      baseUrl,
      apiKey,
      configuredModel,
    };
  });
}

function stringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter(
      (item): item is string =>
        typeof item === "string" && item.trim().length > 0,
    )
    .map((item) => item.trim());
  return out.length > 0 ? out : undefined;
}

function numberArray(v: unknown): number[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter(
    (item): item is number =>
      typeof item === "number" && Number.isFinite(item) && item > 0,
  );
  return out.length > 0 ? out : undefined;
}

function parseImageInfo(book: unknown): HermesImageModelInfo | undefined {
  if (!isRec(book)) return undefined;
  const sizes = stringArray(book.sizes);
  const qualities = stringArray(book.qualities);
  const defaultSize =
    typeof book.default_size === "string" ? book.default_size : undefined;
  const defaultQuality =
    typeof book.default_quality === "string" ? book.default_quality : undefined;
  const maxImages =
    typeof book.max_images === "number" && book.max_images > 0
      ? book.max_images
      : undefined;
  return {
    ...(sizes ? { sizes } : {}),
    ...(qualities ? { qualities } : {}),
    ...(defaultSize ? { defaultSize } : {}),
    ...(defaultQuality ? { defaultQuality } : {}),
    ...(maxImages ? { maxImages } : {}),
  };
}

function parseVideoInfo(book: unknown): HermesVideoModelInfo | undefined {
  if (!isRec(book)) return undefined;
  const durations = numberArray(book.durations);
  const resolutions = stringArray(book.resolutions);
  const aspectRatios = stringArray(book.aspect_ratios);
  const sizes = stringArray(book.sizes);
  const audio =
    book.audio === "none" ||
    book.audio === "optional" ||
    book.audio === "always"
      ? book.audio
      : undefined;
  const quoteRequired =
    typeof book.quote_required === "boolean" ? book.quote_required : undefined;
  return {
    ...(durations ? { durations } : {}),
    ...(resolutions ? { resolutions } : {}),
    ...(aspectRatios ? { aspectRatios } : {}),
    ...(sizes ? { sizes } : {}),
    ...(audio ? { audio } : {}),
    ...(quoteRequired !== undefined ? { quoteRequired } : {}),
  };
}

/**
 * Derive normalized capabilities from a single raw `/v1/models` (or
 * `/v1/videos/models` or `routstrd /models?all=true`) model entry.
 *
 * Implements the cross-surface normalization rules for routstr-rs, TS
 * routstrd, Rust routstrd-client, Python routstr-core, and OpenAI-compatible
 * endpoints.
 */
export function normalizeModelCapabilities(raw: Rec): HermesModelCapabilities {
  const caps: HermesModelCapabilities = {};

  const arch = isRec(raw.architecture) ? raw.architecture : undefined;
  const inputModalities = arch ? stringArray(arch.input_modalities) : undefined;
  const outputModalities = arch
    ? stringArray(arch.output_modalities)
    : undefined;
  const modalityStr =
    arch && typeof arch.modality === "string"
      ? arch.modality.toLowerCase()
      : "";

  if (inputModalities) caps.inputModalities = inputModalities;
  if (outputModalities) caps.outputModalities = outputModalities;

  // Video generation: output_modalities contains "video" OR video_price_book_msat present
  const videoBook = raw.video_price_book_msat;
  const isVideo =
    Boolean(outputModalities?.some((m) => m.toLowerCase() === "video")) ||
    isRec(videoBook) ||
    modalityStr.endsWith("->video");
  if (isVideo) {
    caps.videoGeneration = true;
    const videoInfo = parseVideoInfo(videoBook);
    if (videoInfo) caps.video = videoInfo;
  }

  // Image generation: image_price_book_msat (routstr-rs), pricing.image (Rust client),
  // image_pricing (Python core), sats_pricing.image_output > 0, or output_modalities contains "image"
  const pricing = isRec(raw.pricing) ? raw.pricing : undefined;
  const satsPricing = isRec(raw.sats_pricing) ? raw.sats_pricing : undefined;
  const imageBook =
    (isRec(raw.image_price_book_msat)
      ? raw.image_price_book_msat
      : undefined) ??
    (pricing && isRec(pricing.image) ? pricing.image : undefined) ??
    (isRec(raw.image_pricing) ? raw.image_pricing : undefined);
  const hasImageOutputPricing =
    satsPricing &&
    typeof satsPricing.image_output === "number" &&
    satsPricing.image_output > 0;
  const isImageGen =
    Boolean(imageBook) ||
    Boolean(hasImageOutputPricing) ||
    Boolean(outputModalities?.some((m) => m.toLowerCase() === "image"));
  if (isImageGen) {
    caps.imageGeneration = true;
    const imageInfo = parseImageInfo(imageBook);
    if (imageInfo) caps.image = imageInfo;
  }

  // Vision: input_modalities contains "image" OR left side of modality contains "image"
  const leftModality = modalityStr.includes("->")
    ? (modalityStr.split("->")[0] ?? "")
    : "";
  if (
    inputModalities?.some((m) => m.toLowerCase() === "image") ||
    leftModality.includes("image")
  ) {
    caps.vision = true;
  }

  // Reasoning: `reasoning` object present
  const reasoning = isRec(raw.reasoning) ? raw.reasoning : undefined;
  if (reasoning) {
    caps.reasoning = true;
    const supported = stringArray(reasoning.supported_efforts);
    if (supported) {
      caps.supportedEfforts = supported;
    } else if (isRec(reasoning.effort_map)) {
      const keys = Object.keys(reasoning.effort_map).filter(Boolean);
      if (keys.length > 0) caps.supportedEfforts = keys;
    }
    if (
      typeof reasoning.default_effort === "string" &&
      reasoning.default_effort
    ) {
      caps.defaultEffort = reasoning.default_effort;
    }
    if (typeof reasoning.mandatory === "boolean") {
      caps.reasoningMandatory = reasoning.mandatory;
    }
  }

  // Chat: text model that is not video, decisions, embeddings, or image-only
  const idLower = typeof raw.id === "string" ? raw.id.toLowerCase() : "";
  const isDecisions = modalityStr === "text->decisions";
  const isEmbedding =
    idLower.includes("embedding") ||
    Boolean(outputModalities?.every((m) => m.toLowerCase() === "embeddings"));
  const isImageOnly =
    isImageGen &&
    !outputModalities?.some((m) => m.toLowerCase() === "text") &&
    !(
      satsPricing &&
      typeof satsPricing.completion === "number" &&
      satsPricing.completion > 0
    );
  if (!isVideo && !isDecisions && !isEmbedding && !isImageOnly) {
    caps.chat = true;
  }

  return caps;
}

export function mergeModelCapabilities(
  base: HermesModelCapabilities | undefined,
  extra: HermesModelCapabilities | undefined,
): HermesModelCapabilities {
  if (!base) return extra ?? {};
  if (!extra) return base;
  return {
    ...base,
    ...extra,
    ...(base.supportedEfforts || extra.supportedEfforts
      ? { supportedEfforts: extra.supportedEfforts ?? base.supportedEfforts }
      : {}),
    ...(base.image || extra.image
      ? { image: { ...base.image, ...extra.image } }
      : {}),
    ...(base.video || extra.video
      ? { video: { ...base.video, ...extra.video } }
      : {}),
  };
}

async function fetchJson(
  url: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey && apiKey !== "not-needed") {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const resp = await fetchImpl(url, {
      signal: controller.signal,
      headers,
    });
    if (!resp.ok) return null;
    return (await resp.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer); // The limit covers the body as well.
  }
}

function extractModelRows(body: unknown): Rec[] {
  if (!isRec(body)) return [];
  if (Array.isArray(body.data)) {
    return body.data.filter(
      (m): m is Rec => isRec(m) && typeof m.id === "string",
    );
  }
  // TS routstrd `GET /models?all=true` returns `{ output: { models: [...] } }`
  if (isRec(body.output) && Array.isArray(body.output.models)) {
    return body.output.models.filter(
      (m): m is Rec => isRec(m) && typeof m.id === "string",
    );
  }
  return [];
}

/**
 * Probe one OpenAI / Routstr endpoint for models + normalized capabilities.
 * Also probes `/videos/models` (routstr-rs video cards) and (for `/v1` base
 * URLs) `/models?all=true` (TS `routstrd` full catalog with image models).
 */
export async function probeEndpointModels(
  baseUrl: string,
  apiKey?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  models: string[];
  capabilities: Record<string, HermesModelCapabilities>;
} | null> {
  if (!baseUrl) return null;
  const trimmed = baseUrl.replace(/\/+$/, "");
  const rootWithoutV1 = trimmed.replace(/\/v1$/i, "");

  const urls: string[] = [`${trimmed}/models`, `${trimmed}/videos/models`];
  if (rootWithoutV1 !== trimmed) {
    urls.push(`${rootWithoutV1}/models?all=true`);
  }

  const bodies = await Promise.all(
    urls.map((u) => fetchJson(u, apiKey, fetchImpl)),
  );

  const models: string[] = [];
  const seen = new Set<string>();
  const capabilities: Record<string, HermesModelCapabilities> = {};

  for (const body of bodies) {
    for (const row of extractModelRows(body)) {
      const id = String(row.id);
      if (!seen.has(id)) {
        seen.add(id);
        models.push(id);
      }
      const norm = normalizeModelCapabilities(row);
      capabilities[id] = mergeModelCapabilities(capabilities[id], norm);
    }
  }

  if (models.length === 0) return null;
  return { models, capabilities };
}

/** Probe a small batch of providers in parallel. */
async function probeBatch(
  providers: CustomProviderConfig[],
): Promise<CustomProviderModels[]> {
  return Promise.all(
    providers.map(async (p): Promise<CustomProviderModels> => {
      const discovered = p.baseUrl
        ? await probeEndpointModels(p.baseUrl, p.apiKey)
        : null;
      return {
        name: p.name,
        baseUrl: p.baseUrl,
        configuredModel: p.configuredModel,
        models:
          discovered && discovered.models.length > 0
            ? discovered.models
            : p.configuredModel
              ? [p.configuredModel]
              : [],
        capabilities: discovered?.capabilities ?? {},
      };
    }),
  );
}

/**
 * Fetch the full model list + capabilities from every custom provider in the
 * profile's config.yaml. Returns a map keyed by provider name for quick lookup.
 */
export async function fetchCustomProviderModels(
  hermesHome: string,
): Promise<Map<string, CustomProviderModels>> {
  const providers = readCustomProviders(hermesHome);
  const result = new Map<string, CustomProviderModels>();
  if (providers.length === 0) return result;

  for (let i = 0; i < providers.length; i += PROBE_CONCURRENCY) {
    const batch = providers.slice(i, i + PROBE_CONCURRENCY);
    const resolved = await probeBatch(batch);
    for (const r of resolved) {
      if (r.models.length > 0) result.set(r.name, r);
    }
  }
  return result;
}
