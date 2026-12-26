import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Share } from "@capacitor/share";
import type { HermesTransferRoute } from "@contexcgi/client";
import type { HermesChannelFile } from "@contexcgi/protocol";
import type { ChannelConnection } from "../lib/channel";
import {
  cachedChannelFile,
  CHANNEL_AUTO_IMAGE_BYTES,
  downloadChannelFile,
  downloadError,
  type LocalChannelFile,
  type RemoteFile,
} from "../lib/channel-file";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import { routeLabel } from "../lib/direct";
import { attachmentKind, formatFileSize } from "./AttachmentChips";
import { MediaRenderer } from "./MediaRenderer";

/** One file with its download, and then its preview, Open and Share. */
export function FileAttachment({
  file,
  from,
  connection,
  namespace,
  auto = true,
}: {
  file: HermesChannelFile;
  /** Keep the object the same between renders. */
  from: RemoteFile;
  connection: ChannelConnection | null;
  namespace: string;
  /** Load a small image as soon as it is on screen. */
  auto?: boolean;
}) {
  const kind = attachmentKind(file.name, file.mimeType);
  const [local, setLocal] = useState<LocalChannelFile | null>(null);
  const [bytes, setBytes] = useState<number | null>(null);
  const [route, setRoute] = useState<HermesTransferRoute>();
  const [error, setError] = useState<string | null>(null);
  const [interrupted, setInterrupted] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const autoAttempted = useRef(false);

  const download = useCallback(async () => {
    if (!connection || busy.current) return;
    busy.current = true;
    setError(null);
    setBytes(0);
    try {
      setLocal(
        await downloadChannelFile(
          connection,
          namespace,
          from,
          file,
          (done, via) => {
            setBytes(done);
            setRoute(via);
          },
        ),
      );
    } catch (cause) {
      setInterrupted(connection.signal.aborted);
      setError(downloadError(cause));
    } finally {
      busy.current = false;
      setBytes(null);
    }
  }, [connection, file, from, namespace]);

  // A replaced connection only pauses the transfer; the partial file remains.
  useEffect(() => {
    if (!interrupted || !connection) return;
    setInterrupted(false);
    void download();
  }, [connection, download, interrupted]);

  useEffect(() => {
    if (!hasNativeChannel) return;
    let removed = false;
    void cachedChannelFile(namespace, file)
      .then((value) => {
        if (!removed && value) setLocal(value);
      })
      .catch(() => {});
    return () => {
      removed = true;
    };
  }, [file, namespace]);

  useEffect(() => {
    const node = ref.current;
    if (
      !node ||
      !auto ||
      !hasNativeChannel ||
      !connection ||
      local ||
      kind !== "image" ||
      file.sizeBytes > CHANNEL_AUTO_IMAGE_BYTES
    )
      return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting || autoAttempted.current) return;
      autoAttempted.current = true;
      observer.disconnect();
      void download();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [auto, connection, download, file.sizeBytes, kind, local]);

  const open = async (share: boolean) => {
    if (!local) return;
    setError(null);
    try {
      if (share) await Share.share({ files: [local.uri] });
      else
        await channelNative.openFile({
          path: local.path,
          mimeType: file.mimeType,
        });
    } catch (cause) {
      if (share && cause instanceof Error && /cancel/i.test(cause.message))
        return;
      setError(
        share ? "Couldn't share this file." : "No app could open this file.",
      );
    }
  };

  const src = local ? Capacitor.convertFileSrc(local.uri) : null;
  return (
    <div className="channel-attachment" ref={ref}>
      {src && kind === "audio" ? (
        <audio src={src} controls preload="metadata" aria-label={file.name} />
      ) : null}
      {src && (kind === "image" || kind === "video") ? (
        <MediaRenderer media={{ src, kind, alt: file.name }} />
      ) : null}
      <div className="channel-file-meta">
        <strong>{file.name}</strong>
        <span>{formatFileSize(file.sizeBytes)}</span>
      </div>
      {bytes !== null ? (
        <>
          <progress
            aria-label={`Downloading ${file.name}`}
            value={bytes}
            max={Math.max(1, file.sizeBytes)}
          />
          <div className="channel-file-meta">
            <span>
              {Math.floor((100 * bytes) / Math.max(1, file.sizeBytes))}%
              {route ? ` ${routeLabel(route)}` : ""}
            </span>
          </div>
        </>
      ) : null}
      {error ? (
        <div className="channel-file-error" role="status">
          {error}
        </div>
      ) : null}
      {local ? (
        <div className="channel-file-actions">
          <button
            type="button"
            className="button secondary compact"
            onClick={() => void open(false)}
          >
            Open
          </button>
          <button
            type="button"
            className="button secondary compact"
            onClick={() => void open(true)}
          >
            Share
          </button>
        </div>
      ) : bytes === null ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={!connection || !hasNativeChannel}
          onClick={() => void download()}
        >
          {!hasNativeChannel
            ? "Download on Android"
            : error
              ? "Retry download"
              : "Download"}
        </button>
      ) : null}
    </div>
  );
}
