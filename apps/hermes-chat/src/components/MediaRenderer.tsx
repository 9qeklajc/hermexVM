import { useEffect, useState } from "react";
import type { HermesChatClient } from "../lib/api";

export type InlineMediaDescriptor = {
  kind: "image" | "video" | "audio";
  src: string;
  alt: string;
  /** Non-empty when referencing a FileTransferRegistry id via `hermex-file://<id>`. */
  fileId?: string;
};

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg)(?:[?#].*)?$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|ogg|oga|opus|m4a|aac|flac)(?:[?#].*)?$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv)(?:[?#].*)?$/i;

export function classifyMediaUrl(
  url: string,
): { kind: InlineMediaDescriptor["kind"]; fileId?: string } | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("hermex-file://")) {
    let fileId: string;
    try {
      fileId = decodeURIComponent(trimmed.slice("hermex-file://".length));
    } catch {
      return null; // Malformed: a message must never break the whole screen.
    }
    if (AUDIO_EXT_RE.test(fileId)) return { kind: "audio", fileId };
    if (VIDEO_EXT_RE.test(fileId)) return { kind: "video", fileId };
    if (IMAGE_EXT_RE.test(fileId)) return { kind: "image", fileId };
    return null;
  }

  if (trimmed.startsWith("data:audio/")) return { kind: "audio" };
  if (trimmed.startsWith("data:image/")) return { kind: "image" };
  if (trimmed.startsWith("data:video/")) return { kind: "video" };

  if (/^https?:\/\//i.test(trimmed)) {
    if (AUDIO_EXT_RE.test(trimmed)) return { kind: "audio" };
    if (VIDEO_EXT_RE.test(trimmed)) return { kind: "video" };
    if (IMAGE_EXT_RE.test(trimmed)) return { kind: "image" };
  }
  return null;
}

/** Format a FileTransferDescriptor as a markdown media link for chat bubbles. */
export function formatBridgeMediaMarkdown(fileId: string, alt: string): string {
  const safeAlt = alt.replace(/[[\]]/g, "").slice(0, 120) || "media";
  return `![${safeAlt}](hermex-file://${encodeURIComponent(fileId)})`;
}

// Cache downloaded bridge blobs by fileId so re-renders / scrolling don't re-fetch.
const blobUrlCache = new Map<string, string>();
const inflightDownloads = new Map<string, Promise<string>>();

function loadBridgeFileBlobUrl(
  client: HermesChatClient,
  fileId: string,
): Promise<string> {
  const cached = blobUrlCache.get(fileId);
  if (cached) return Promise.resolve(cached);
  const existing = inflightDownloads.get(fileId);
  if (existing) return existing;
  const promise = client
    .downloadFileBytes(fileId)
    .then(({ file, bytes }) => {
      const blob = new Blob([bytes as unknown as BlobPart], {
        type: file.mimeType || "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      blobUrlCache.set(fileId, url);
      return url;
    })
    .finally(() => {
      inflightDownloads.delete(fileId);
    });
  inflightDownloads.set(fileId, promise);
  return promise;
}

export function MediaRenderer({
  media,
  client,
}: {
  media: InlineMediaDescriptor;
  client?: HermesChatClient | null;
}) {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() =>
    media.fileId ? (blobUrlCache.get(media.fileId) ?? null) : media.src,
  );
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!media.fileId) {
      setResolvedUrl(media.src);
      setError(null);
      return;
    }
    const cached = blobUrlCache.get(media.fileId);
    if (cached) {
      setResolvedUrl(cached);
      setError(null);
      return;
    }
    if (!client) {
      setError("Connect to bridge to load media");
      return;
    }
    let cancelled = false;
    setError(null);
    loadBridgeFileBlobUrl(client, media.fileId)
      .then((url) => {
        if (!cancelled) setResolvedUrl(url);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, media.fileId, media.src]);

  if (error) {
    return (
      <div className="md-media-error">
        <span>
          Could not load {media.kind}: {error}
        </span>
      </div>
    );
  }

  if (!resolvedUrl) {
    return (
      <div className="md-media-loading">
        <span className="voice-spinner" />
        <span>Loading {media.kind}…</span>
      </div>
    );
  }

  if (media.kind === "audio")
    return (
      <figure className="md-media">
        <audio
          controls
          preload="none"
          src={resolvedUrl}
          aria-label={media.alt || "Audio attachment"}
        />
        {media.alt && <figcaption>{media.alt}</figcaption>}
      </figure>
    );
  if (media.kind === "video") {
    return (
      <figure className="md-media md-media--video">
        <video
          src={resolvedUrl}
          controls
          playsInline
          preload="metadata"
          aria-label={media.alt || "Generated video"}
        />
        {media.alt ? <figcaption>{media.alt}</figcaption> : null}
      </figure>
    );
  }

  return (
    <>
      <figure className="md-media md-media--image">
        <button
          type="button"
          className="md-media-image-btn"
          onClick={() => setExpanded(true)}
          aria-label={`Inspect image: ${media.alt || "image"}`}
        >
          <img src={resolvedUrl} alt={media.alt || "Image"} loading="lazy" />
        </button>
        {media.alt ? <figcaption>{media.alt}</figcaption> : null}
      </figure>
      {expanded ? (
        <div
          className="media-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={media.alt || "Image preview"}
          onClick={() => setExpanded(false)}
        >
          <img
            src={resolvedUrl}
            alt={media.alt || "Image"}
            onClick={(event) => event.stopPropagation()}
          />
          <button
            type="button"
            className="media-lightbox__close"
            onClick={() => setExpanded(false)}
            aria-label="Close preview"
          >
            ×
          </button>
        </div>
      ) : null}
    </>
  );
}
