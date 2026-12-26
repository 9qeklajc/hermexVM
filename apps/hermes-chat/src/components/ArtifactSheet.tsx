import { useEffect, useMemo, useState } from "react";
import type { HermesChannelFile } from "@contexcgi/protocol";
import type { HermesChatClient } from "../lib/api";
import type { Artifact } from "../lib/artifacts";
import type { ChannelConnection } from "../lib/channel";
import { downloadError, FILE_GONE } from "../lib/channel-file";
import { sourceBadge } from "../lib/chat";
import { formatFileSize } from "./AttachmentChips";
import { FileAttachment } from "./FileAttachment";

const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "full",
  timeStyle: "short",
});

/** Where a file was sent or received, in words. */
export function artifactPlace({ channel, chat }: Artifact): string {
  if (channel) return channel.name;
  return chat ? chat.title || "Untitled chat" : "Generated in the app";
}

/** A file of an agent chat: its details are asked for first, not its bytes. */
function UploadedFile({
  fileId,
  name,
  client,
  connection,
  namespace,
}: {
  fileId: string;
  name: string;
  client: HermesChatClient | null;
  connection: ChannelConnection | null;
  namespace: string;
}) {
  const [file, setFile] = useState<HermesChannelFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const from = useMemo(() => ({ kind: "file" as const, id: fileId }), [fileId]);
  useEffect(() => {
    if (!client || file) return;
    let stale = false;
    setError(null);
    client
      .getFile(fileId)
      .then(({ sizeBytes, sha256, mimeType }) => {
        if (!stale) setFile({ name, sizeBytes, sha256, mimeType });
      })
      .catch((cause: unknown) => {
        if (stale) return;
        const words = downloadError(cause);
        setError(words === FILE_GONE ? words : "Could not reach the file.");
      });
    return () => {
      stale = true;
    };
  }, [client, file, fileId, name]);
  if (file)
    return (
      <FileAttachment {...{ file, from, connection, namespace }} auto={false} />
    );
  return (
    <p className="field-help" role="status">
      {error ??
        (client ? "Asking the bridge…" : "Connect to the bridge to load it.")}
    </p>
  );
}

function Contents({
  item,
  ...access
}: {
  item: Artifact;
  client: HermesChatClient | null;
  connection: ChannelConnection | null;
  namespace: string;
}) {
  const { attachment, state } = item;
  const from = useMemo(
    () =>
      attachment && {
        ...{ kind: "channel" as const, messageId: attachment.messageId },
        index: attachment.index,
      },
    [attachment],
  );
  if (attachment && from)
    return (
      <FileAttachment
        file={attachment.file}
        from={from}
        connection={access.connection}
        namespace={access.namespace}
        auto={false}
      />
    );
  if (state === "link")
    return (
      <>
        <a
          className="button secondary"
          href={item.url}
          target="_blank"
          rel="noreferrer noopener"
        >
          Open link
        </a>
        <p className="field-help artifact-url">{item.url}</p>
      </>
    );
  if (state === "available" && item.fileId)
    return <UploadedFile fileId={item.fileId} name={item.name} {...access} />;
  return (
    <p className="artifact-gone" role="status">
      {state === "host"
        ? "This file is on the bridge’s computer, outside the folder it shares. Ask the agent to send it in a channel."
        : FILE_GONE}
    </p>
  );
}

/** One file: what it is, where it comes from and what can be done with it. */
export function ArtifactSheet({
  item,
  onShow,
  onOnly,
  onClose,
  ...access
}: {
  item: Artifact;
  client: HermesChatClient | null;
  connection: ChannelConnection | null;
  namespace: string;
  /** Opens the conversation at its message; missing if there is none. */
  onShow?: () => void;
  /** Lists only the files of the same conversation. */
  onOnly?: () => void;
  onClose: () => void;
}) {
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  const badge = item.chat && sourceBadge(item.chat.source);
  const archived = item.channel?.archived || item.chat?.archived;
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet channel-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2 className="artifact-title">{item.name}</h2>
          <button
            type="button"
            className="button secondary compact"
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <div className="channel-sheet-fields">
          <dl className="artifact-facts">
            <dt>{item.from === "client" ? "Sent" : "Received"}</dt>
            <dd>{dateTime.format(item.at)}</dd>
            <dt>In</dt>
            <dd>
              {artifactPlace(item)}
              {badge ? ` · ${badge}` : ""}
              {archived ? " · archived" : ""}
            </dd>
            {item.sizeBytes === undefined ? null : (
              <>
                <dt>Size</dt>
                <dd>{formatFileSize(item.sizeBytes)}</dd>
              </>
            )}
          </dl>
          <Contents item={item} {...access} />
          {onShow ? (
            <button type="button" className="button primary" onClick={onShow}>
              {item.channel ? "Show in channel" : "Show in chat"}
            </button>
          ) : null}
          {onOnly ? (
            <button type="button" className="button secondary" onClick={onOnly}>
              {item.channel
                ? "Only files from this channel"
                : "Only files from this chat"}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
