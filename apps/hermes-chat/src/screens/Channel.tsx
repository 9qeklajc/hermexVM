import { useCallback, useEffect, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Share } from "@capacitor/share";
import type { HermesChannelFile } from "@contexcgi/protocol";
import {
  AttachmentChips,
  attachmentKind,
  formatFileSize,
} from "../components/AttachmentChips";
import { FileUploader } from "../components/FileUploader";
import { Markdown } from "../components/Markdown";
import { MediaRenderer } from "../components/MediaRenderer";
import { EmptyState, Spinner, TopBar } from "../components/ui";
import { useChannel } from "../lib/channel-context";
import {
  cachedChannelFile,
  CHANNEL_AUTO_IMAGE_BYTES,
  downloadChannelFile,
  type LocalChannelFile,
} from "../lib/channel-file";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import type { FileTransferDescriptor, HermesChatClient } from "../lib/api";
import { useConnectionState } from "../lib/store";

function ChannelAttachment({
  file,
  messageId,
  index,
  client,
}: {
  file: HermesChannelFile;
  messageId: string;
  index: number;
  client: HermesChatClient | null;
}) {
  const kind = attachmentKind(file.name, file.mimeType);
  const [local, setLocal] = useState<LocalChannelFile | null>(null);
  const [bytes, setBytes] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const autoAttempted = useRef(false);

  const download = useCallback(async () => {
    if (!client || busy.current) return;
    busy.current = true;
    setError(null);
    setBytes(0);
    try {
      setLocal(
        await downloadChannelFile(client, messageId, index, file, setBytes),
      );
    } catch (cause) {
      setError(
        cause instanceof Error &&
          cause.message.startsWith("Attachment checksum")
          ? cause.message
          : "Download interrupted. Try again to resume.",
      );
    } finally {
      busy.current = false;
      setBytes(null);
    }
  }, [client, file, index, messageId]);

  useEffect(() => {
    if (!hasNativeChannel) return;
    let removed = false;
    void cachedChannelFile(file)
      .then((value) => {
        if (!removed && value) setLocal(value);
      })
      .catch(() => {});
    return () => {
      removed = true;
    };
  }, [file]);

  useEffect(() => {
    const node = ref.current;
    if (
      !node ||
      !hasNativeChannel ||
      !client ||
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
  }, [client, download, file.sizeBytes, kind, local]);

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
        <progress
          aria-label={`Downloading ${file.name}`}
          value={bytes}
          max={Math.max(1, file.sizeBytes)}
        />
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
          disabled={!client || !hasNativeChannel}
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

const time = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "short",
});

export function ChannelScreen() {
  const { engine, state } = useChannel();
  const {
    client: connected,
    transportReplacing,
    waitForClient,
  } = useConnectionState();
  const client = transportReplacing ? null : connected;
  const canSend = Boolean(
    engine && client && state.availability === "available",
  );
  const [text, setText] = useState("");
  const [files, setFiles] = useState<FileTransferDescriptor[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const onUploaded = useCallback(
    (file: FileTransferDescriptor) => setFiles((current) => [...current, file]),
    [],
  );

  useEffect(() => {
    if (follow.current && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [state.messages, state.replies]);

  async function send() {
    if (!canSend || !engine || saving || (!text.trim() && !files.length))
      return;
    setSaving(true);
    setSaveError(false);
    try {
      await engine.enqueue(
        text.trim(),
        files.map((file) => file.id),
      );
      setText("");
      setFiles([]);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="screen chat-screen channel-screen">
      <TopBar
        title="Channel"
        subtitle="Messages between you and your agents"
        back
      />
      <div
        className="chat-scroll"
        ref={scroll}
        onScroll={(event) => {
          const node = event.currentTarget;
          follow.current =
            node.scrollHeight - node.clientHeight - node.scrollTop < 80;
        }}
      >
        {!state.messages.length && !state.replies.length ? (
          state.availability === "checking" && client ? (
            <Spinner />
          ) : (
            <EmptyState
              title={
                state.availability === "unavailable"
                  ? "Channel unavailable"
                  : "No channel messages yet"
              }
              hint={client ? undefined : "Connect to the bridge to sync."}
            />
          )
        ) : (
          <div
            className="chat-items channel-items"
            role="log"
            aria-label="Channel messages"
          >
            {state.messages.map((message) => {
              const side = message.from === "agent" ? "assistant" : "user";
              return (
                <div
                  className={`bubble-row ${side}`}
                  key={`${state.cursor?.storeId}:${message.seq}`}
                >
                  <article className={`bubble ${side}`}>
                    {message.from === "agent" ? (
                      <div className="channel-sender">
                        {message.sender || "Agent"}
                      </div>
                    ) : null}
                    {message.text ? <Markdown text={message.text} /> : null}
                    {message.files.map((file, index) => (
                      <ChannelAttachment
                        key={index}
                        file={file}
                        index={index}
                        messageId={message.id}
                        client={client}
                      />
                    ))}
                    <time>{time.format(message.at)}</time>
                  </article>
                </div>
              );
            })}
            {state.replies.map((reply) => (
              <div className="bubble-row user" key={reply.id}>
                <article className="bubble user">
                  {reply.text ? <Markdown text={reply.text} /> : null}
                  {reply.fileIds?.length ? (
                    <div>
                      {reply.fileIds.length} attachment
                      {reply.fileIds.length === 1 ? "" : "s"}
                    </div>
                  ) : null}
                  {state.sending.has(reply.id) ? (
                    <div role="status">Sending…</div>
                  ) : (
                    <div className="channel-file-actions" role="status">
                      <span>Send not confirmed</span>
                      <button
                        className="button secondary compact"
                        disabled={!canSend}
                        onClick={() => void engine?.retry(reply.id)}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                </article>
              </div>
            ))}
          </div>
        )}
      </div>
      <AttachmentChips
        files={files}
        onRemove={(index) =>
          setFiles((current) =>
            current.filter((_, position) => position !== index),
          )
        }
      />
      {saveError ? (
        <div className="channel-composer-error" role="alert">
          Could not save your reply. Try again.
        </div>
      ) : null}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <div className="composer-field">
          <textarea
            aria-label="Reply to channel"
            placeholder={client ? "Reply to channel…" : "Waiting for bridge…"}
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value)}
            readOnly={saving}
          />
          {connected ? (
            <FileUploader
              client={connected}
              waitForClient={waitForClient}
              onUploaded={onUploaded}
              disabled={!canSend || saving}
            />
          ) : null}
        </div>
        <button
          type="submit"
          className="send-button"
          disabled={!canSend || saving || (!text.trim() && !files.length)}
          aria-label="Send reply"
        >
          <svg
            width="21"
            height="21"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13" />
          </svg>
        </button>
      </form>
    </div>
  );
}
