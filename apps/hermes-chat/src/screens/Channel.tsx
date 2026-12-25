import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Capacitor } from "@capacitor/core";
import { Share } from "@capacitor/share";
import type { HermesTransferRoute } from "@contexcgi/client";
import {
  HERMES_MAIN_CHANNEL_ID,
  type HermesChannelFile,
} from "@contexcgi/protocol";
import {
  AttachmentChips,
  attachmentKind,
  formatFileSize,
} from "../components/AttachmentChips";
import { ChannelSheet } from "../components/ChannelSheet";
import {
  ReplyPreview,
  SendIcon,
  SentReply,
  useAutoGrow,
  useVisualViewportTop,
} from "../components/ComposerParts";
import { ConversationCost } from "../components/Costs";
import { ContextCare } from "../components/ContextCare";
import { FileUploader } from "../components/FileUploader";
import { Markdown } from "../components/Markdown";
import { MediaRenderer } from "../components/MediaRenderer";
import { SelectTextSheet } from "../components/Copy";
import { MessageActions, useMessagePress } from "../components/MessageActions";
import { ModelPicker } from "../components/ModelPicker";
import {
  SpeechAction,
  SpeechStatus,
  useNewReplies,
  useReader,
} from "../components/SpeechControls";
import { RequestCard } from "../components/RequestCard";
import { ChannelTalk, talkKey } from "../components/TalkControl";
import { WaitingSpeech } from "../components/Waiting";
import { EmptyState, Spinner, TopBar } from "../components/ui";
import { VoiceRecorder } from "../components/VoiceRecorder";
import { useChannel } from "../lib/channel-context";
import { openRequests, typedAnswer } from "../lib/channel-request";
import {
  updateChannelDraft,
  useChannelDraft,
  withoutSent,
} from "../lib/channel-draft";
import {
  cachedChannelFile,
  CHANNEL_AUTO_IMAGE_BYTES,
  downloadChannelFile,
  downloadError,
  type LocalChannelFile,
} from "../lib/channel-file";
import {
  blockedSwitch,
  modelCommand,
  modelLabel,
  parseModelCommand,
  providerLabel,
  readableText,
  recentSwitches,
  type ModelSwitch,
} from "../lib/channel-model";
import {
  blockedTidy,
  COMMAND_LABELS,
  contextCommand,
  FRESH_COMMAND,
  freshStarts,
  TIDY_COMMAND,
  tidyOutcomes,
} from "../lib/context-care";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import { routeLabel } from "../lib/direct";
import { channelView, type ChannelConnection } from "../lib/channel";
import type { FileTransferDescriptor } from "../lib/api";
import {
  formatReplyMessage,
  parseReplyMessage,
  type ReplyTarget,
} from "../lib/chat";
import { copyText } from "../lib/clipboard";
import { useConnectionState } from "../lib/store";
import { appendTranscript } from "../lib/voice";
import { channelVoiceKey } from "../lib/voice-draft";

function ChannelAttachment({
  file,
  messageId,
  index,
  connection,
  namespace,
}: {
  file: HermesChannelFile;
  messageId: string;
  index: number;
  connection: ChannelConnection | null;
  namespace: string;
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
          { kind: "channel", messageId, index },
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
  }, [connection, file, index, messageId, namespace]);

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
  }, [connection, download, file.sizeBytes, kind, local]);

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

/** A sent message; the app's own commands in words, a quote apart from the answer. */
function ClientText({ text, latest }: { text: string; latest?: boolean }) {
  const care = contextCommand(text);
  if (care)
    return (
      <div className="channel-model-switch" title={text}>
        <strong>{COMMAND_LABELS[care]}</strong>
        <span>
          {care === "tidy"
            ? latest
              ? "Waiting for Hermes. This can take a minute."
              : "Summarise the older messages"
            : "Forget the conversation so far"}
        </span>
      </div>
    );
  const target = parseModelCommand(text);
  const reply = target ? null : parseReplyMessage(text);
  if (reply)
    return (
      <>
        <SentReply author={reply.author} quote={reply.quote} />
        {reply.message ? <Markdown text={reply.message} /> : null}
      </>
    );
  if (!target) return <Markdown text={text} />;
  return (
    <div className="channel-model-switch" title={text}>
      <strong>Switch to {modelLabel(target.model)}</strong>
      <span>
        {providerLabel(target.provider)}
        {target.global ? " · also for new conversations" : ""}
      </span>
    </div>
  );
}

/** `message` is what its actions copy and quote. */
function MessageBubble({
  message,
  side,
  onOpen,
  children,
}: {
  message: ReplyTarget;
  side: "assistant" | "user";
  onOpen: (message: ReplyTarget) => void;
  children: ReactNode;
}) {
  const pressProps = useMessagePress({
    ...message,
    enabled: true,
    onOpen: () => onOpen(message),
  });
  return (
    // Not a button for screen readers: it holds text, players and buttons.
    <div
      className={`bubble-row ${side} message-pressable`}
      {...pressProps}
      role="group"
    >
      <article className={`bubble ${side}`}>{children}</article>
    </div>
  );
}

const time = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeStyle: "short",
});

export function ChannelScreen({ id }: { id: string }) {
  const { engine, namespace, state, active } = useChannel();
  const {
    client: connected,
    transportReplacing,
    waitForClient,
  } = useConnectionState();
  const client = transportReplacing ? null : connected;
  const view = channelView(state, id);
  const { channel, agent, messages, replies } = view;
  const reader = useReader(`${namespace}:${id}`);
  const talkScope = `${namespace}/channel/`;
  useNewReplies(state, id, active && Boolean(client), reader.readNew);
  const isMain = id === HERMES_MAIN_CHANNEL_ID;
  const online = Boolean(
    engine && client && state.availability === "available",
  );
  const archived = Boolean(channel?.archivedAt);
  const canSend = online && Boolean(channel) && !archived;
  const draftKey = channelVoiceKey(namespace ?? "", id);
  const draft = useChannelDraft(draftKey);
  const { text, files, reply: replyTarget } = draft;
  const composer = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(composer, text);
  const visualViewportTop = useVisualViewportTop();
  const [selected, setSelected] = useState<ReplyTarget | null>(null);
  const [selecting, setSelecting] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [switchGlobal, setSwitchGlobal] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const loadingFromBottom = useRef<number | null>(null);
  const onUploaded = useCallback(
    (file: FileTransferDescriptor) => {
      updateChannelDraft(draftKey, ({ files }) => ({
        files: [...files, file],
      }));
      window.setTimeout(() => composer.current?.focus(), 0);
    },
    [draftKey],
  );
  const onTranscript = useCallback(
    (transcript: string) =>
      updateChannelDraft(draftKey, ({ text }) => ({
        text: appendTranscript(text, transcript),
      })),
    [draftKey],
  );

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2_000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    void engine?.view(id).catch(() => {});
  }, [engine, id]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    if (loadingFromBottom.current !== null) {
      // Older messages were added above; stay on the one being read.
      node.scrollTop = node.scrollHeight - loadingFromBottom.current;
      loadingFromBottom.current = null;
    } else if (follow.current) {
      node.scrollTop = node.scrollHeight;
    }
  }, [state.messages, state.replies, state.requests, state.viewed]);

  useEffect(() => {
    if (atBottom && active && state.viewed === id)
      void engine?.markSeen().catch(() => {});
  }, [active, atBottom, engine, id, state.messages, state.viewed]);

  function loadOlder() {
    const node = scroll.current;
    if (!node || !engine) return;
    loadingFromBottom.current = node.scrollHeight - node.scrollTop;
    void engine.loadOlder().catch(() => {
      loadingFromBottom.current = null;
    });
  }

  async function send() {
    if (!canSend || !engine || saving || (!text.trim() && !files.length))
      return;
    const typed =
      replyTarget || files.length
        ? undefined
        : typedAnswer(text, openRequests(state, id));
    if (typed === "several") {
      setSaveError("Several questions are open. Tap the card you mean.");
      return;
    }
    follow.current = true;
    setSaving(true);
    setSaveError(null);
    if (typed) {
      try {
        if (await engine.answer(typed.id, typed.answer))
          updateChannelDraft(draftKey, (now) => withoutSent(now, draft));
        else setSaveError("This question is no longer open.");
      } catch {
        setSaveError("Your answer was not confirmed. Check the connection.");
      } finally {
        setSaving(false);
      }
      return;
    }
    try {
      await engine.enqueue(
        id,
        replyTarget ? formatReplyMessage(replyTarget, text) : text.trim(),
        files.map((file) => file.id),
      );
      updateChannelDraft(draftKey, (now) => withoutSent(now, draft));
    } catch (cause) {
      setSaveError(
        cause instanceof RangeError
          ? cause.message
          : "Could not save your reply. Try again.",
      );
    } finally {
      setSaving(false);
    }
  }

  function replyToSelected() {
    updateChannelDraft(draftKey, () => ({ reply: selected }));
    setSelected(null);
    window.setTimeout(() => composer.current?.focus(), 0);
  }

  async function copySelected() {
    if (!selected) return;
    setSelected(null);
    setNotice(
      await copyText(selected.text).then(
        () => "Copied",
        () => "Could not copy",
      ),
    );
  }

  const blocked = blockedSwitch(view);
  const tidyBlocked = blockedTidy(view);
  const fresh = freshStarts(messages);
  const outcomes = tidyOutcomes(messages);

  // The gateway serves the root profile, whose catalog the picker shows. What
  // that profile marks as current is its default, not this conversation's.
  const loadModels = useCallback(async () => {
    if (!client || !engine) throw new Error("Bridge is reconnecting");
    const options = await client.listModels({ agentId: "default" });
    const current = engine.snapshot().agents[id];
    return {
      model: current?.model ?? "",
      provider: current?.provider ?? "",
      providers: options.providers
        // The bridge's own media node; Hermes has no such provider.
        .filter((provider) => provider.slug !== "routstr-node")
        .map((provider) => ({
          ...provider,
          isCurrent: provider.slug === current?.provider,
        })),
    };
  }, [client, engine, id]);

  async function switchModel(target: ModelSwitch, stopFirst = false) {
    await command(modelCommand(target), stopFirst);
  }

  /** Hermes answers in the channel. */
  async function command(text: string, stopFirst = false) {
    if (!engine) return;
    follow.current = true;
    await engine.enqueueInOrder(id, stopFirst ? ["/stop", text] : [text]);
  }

  return (
    <div
      className="screen chat-screen channel-screen"
      style={
        {
          "--chat-visual-viewport-top": `${visualViewportTop}px`,
        } as CSSProperties
      }
    >
      <TopBar
        title={channel?.name ?? id}
        subtitle={
          <span className="channel-subtitle">
            {state.availability === "available" ? (
              <ConversationCost
                target={{ channel: id }}
                running={Boolean(agent?.busy)}
              />
            ) : null}
            <span>
              {client && agent?.busy ? (
                <span className="working-text">working…</span>
              ) : isMain ? (
                "Your main conversation"
              ) : (
                channel?.purpose
              )}
            </span>
          </span>
        }
        back
        trailing={
          state.availability === "unavailable" || archived ? null : (
            <>
              {agent?.context ? (
                <ContextCare
                  context={agent.context}
                  busy={agent.busy}
                  disabled={!canSend}
                  conversation={`${namespace}/${id}`}
                  onOpen={() => void engine?.trigger()}
                  onTidy={(stopFirst) => command(TIDY_COMMAND, stopFirst)}
                  onFresh={() => command(FRESH_COMMAND)}
                  freshHelp="The agent forgets this conversation. Your messages stay in the app."
                  freshWarning="The agent forgets everything said here so far. This cannot be undone. Your messages stay in the app."
                />
              ) : null}
              <button
                type="button"
                className="model-pill channel-model"
                aria-label={
                  agent?.model
                    ? `Model: ${modelLabel(agent.model)}. Switch model`
                    : "Switch model"
                }
                disabled={!canSend}
                onClick={() => {
                  setSwitchGlobal(false);
                  setPicking(true);
                }}
              >
                {agent?.model ? modelLabel(agent.model) : "Model"}
              </button>
              {isMain || !channel ? null : (
                <button
                  type="button"
                  className="button secondary compact"
                  disabled={!online}
                  onClick={() => setEditing(true)}
                >
                  Edit
                </button>
              )}
            </>
          )
        }
      />
      <div
        className="chat-scroll"
        ref={scroll}
        onScroll={(event) => {
          const node = event.currentTarget;
          follow.current =
            node.scrollHeight - node.clientHeight - node.scrollTop < 80;
          setAtBottom(follow.current);
        }}
      >
        {!messages.length && !replies.length ? (
          !view.loaded || (state.availability === "checking" && client) ? (
            <Spinner />
          ) : (
            <EmptyState
              title={
                state.availability === "unavailable"
                  ? "Channel unavailable"
                  : "No messages yet"
              }
              hint={
                client
                  ? "Say what you need. Your main agent answers here and hires helpers if the work calls for them."
                  : "Connect to the bridge to sync."
              }
            />
          )
        ) : (
          <div
            className="chat-items channel-items"
            role="log"
            aria-label="Channel messages"
          >
            {view.hasOlder ? (
              <button
                type="button"
                className="button secondary compact"
                onClick={loadOlder}
              >
                Load older
              </button>
            ) : null}
            {messages.map((message) => {
              const side = message.from === "agent" ? "assistant" : "user";
              const outcome = outcomes.get(message.id);
              const request = state.requests.find(
                ({ messageId }) => messageId === message.id,
              );
              if (request && engine)
                return (
                  <RequestCard
                    key={`${state.cursor?.storeId}:${message.seq}`}
                    request={request}
                    online={canSend}
                    onAnswer={(requestId, answer) =>
                      engine.answer(requestId, answer)
                    }
                  />
                );
              return (
                <Fragment key={`${state.cursor?.storeId}:${message.seq}`}>
                  {fresh.has(message.id) ? (
                    <div className="fresh-start-divider">
                      Agent started fresh here
                    </div>
                  ) : null}
                  <MessageBubble
                    side={side}
                    message={{
                      author:
                        message.from === "agent"
                          ? message.sender || "Agent"
                          : "You",
                      text: readableText({
                        ...message,
                        files: message.files.map(({ name }) => name),
                      }),
                    }}
                    onOpen={setSelected}
                  >
                    {message.from === "agent" ? (
                      <div className="channel-sender">
                        {message.sender || "Agent"}
                      </div>
                    ) : null}
                    {outcome ? <strong>{outcome}</strong> : null}
                    {!message.text ? null : message.from === "client" ? (
                      <ClientText
                        text={message.text}
                        latest={message === messages.at(-1)}
                      />
                    ) : (
                      <Markdown text={message.text} />
                    )}
                    {namespace &&
                      message.files.map((file, index) => (
                        <ChannelAttachment
                          key={index}
                          file={file}
                          index={index}
                          messageId={message.id}
                          connection={state.connection}
                          namespace={namespace}
                        />
                      ))}
                    {message.id === blocked ? (
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={!canSend}
                        onClick={() => {
                          const target = parseModelCommand(message.text);
                          if (target)
                            void switchModel(target, true).catch(() =>
                              setSaveError(
                                "Could not save the switch. Try again.",
                              ),
                            );
                        }}
                      >
                        Stop current task and switch
                      </button>
                    ) : null}
                    {message.id === tidyBlocked ? (
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={!canSend}
                        onClick={() =>
                          void command(TIDY_COMMAND, true).catch(() =>
                            setSaveError("Could not send this. Try again."),
                          )
                        }
                      >
                        Stop current task and tidy up
                      </button>
                    ) : null}
                    <time>{time.format(message.at)}</time>
                  </MessageBubble>
                </Fragment>
              );
            })}
            {replies.map((reply) => (
              <MessageBubble
                key={reply.id}
                side="user"
                message={{
                  author: "You",
                  text: readableText({
                    from: "client",
                    text: reply.text,
                    files: reply.fileIds?.length ?? 0,
                  }),
                }}
                onOpen={setSelected}
              >
                {reply.text ? <ClientText text={reply.text} /> : null}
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
                    <span>
                      {state.errors.get(reply.id) ?? "Send not confirmed"}
                    </span>
                    <button
                      className="button secondary compact"
                      disabled={!canSend}
                      onClick={() => void engine?.retry(reply.id)}
                    >
                      Retry
                    </button>
                    <button
                      type="button"
                      className="button secondary compact"
                      onClick={() =>
                        void engine?.discard(reply.id).catch(() => {})
                      }
                    >
                      Discard
                    </button>
                  </div>
                )}
              </MessageBubble>
            ))}
          </div>
        )}
      </div>
      <WaitingSpeech conversation={talkKey(talkScope, id)} />
      <SpeechStatus reader={reader} />
      {replyTarget && !archived ? (
        <ReplyPreview
          target={replyTarget}
          onCancel={() => updateChannelDraft(draftKey, () => ({ reply: null }))}
        />
      ) : null}
      <AttachmentChips
        files={files}
        onRemove={(index) =>
          updateChannelDraft(draftKey, ({ files }) => ({
            files: files.filter((_, position) => position !== index),
          }))
        }
      />
      <div className="channel-notice" role="status">
        {notice ? <span>{notice}</span> : null}
      </div>
      {saveError ? (
        <div className="channel-composer-error" role="alert">
          {saveError}
        </div>
      ) : null}
      {archived ? (
        <div className="channel-archived" role="status">
          <span>This channel is archived.</span>
          <button
            type="button"
            className="button secondary compact"
            disabled={!online}
            onClick={() =>
              void engine
                ?.saveChannel({ id, archived: false })
                .catch(() => setSaveError("Could not restore the channel."))
            }
          >
            Restore
          </button>
        </div>
      ) : (
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <div className="composer-field">
            <textarea
              ref={composer}
              enterKeyHint="enter"
              aria-label={`Message ${channel?.name ?? id}`}
              placeholder={client ? "Message…" : "Waiting for bridge…"}
              rows={1}
              value={text}
              onChange={(event) =>
                updateChannelDraft(draftKey, () => ({
                  text: event.target.value,
                }))
              }
              readOnly={saving}
            />
            {connected ? (
              <>
                <FileUploader
                  client={connected}
                  waitForClient={waitForClient}
                  onUploaded={onUploaded}
                  disabled={!canSend || saving}
                />
                <VoiceRecorder
                  key={draftKey}
                  client={connected}
                  disabled={!canSend}
                  draftKey={draftKey}
                  onBusyChange={setRecording}
                  onTranscript={onTranscript}
                />
              </>
            ) : null}
          </div>
          {connected && engine && channel ? (
            <ChannelTalk
              client={connected}
              scope={talkScope}
              engine={engine}
              channel={id}
              online={online}
              busy={Boolean(agent?.busy)}
              occupied={!agent || recording || saving}
            />
          ) : null}
          <button
            type="submit"
            className="send-button"
            disabled={!canSend || saving || (!text.trim() && !files.length)}
            aria-label="Send message"
          >
            <SendIcon />
          </button>
        </form>
      )}
      {selected ? (
        <MessageActions onClose={() => setSelected(null)}>
          {selected.author !== "You" && (
            <SpeechAction
              reader={reader}
              text={selected.text}
              close={() => setSelected(null)}
            />
          )}
          {archived ? null : (
            <button type="button" onClick={replyToSelected}>
              Reply
            </button>
          )}
          <button type="button" onClick={() => void copySelected()}>
            Copy
          </button>
          <button
            type="button"
            onClick={() => {
              setSelecting(selected.text);
              setSelected(null);
            }}
          >
            Select text
          </button>
        </MessageActions>
      ) : null}
      {selecting !== null ? (
        <SelectTextSheet text={selecting} onClose={() => setSelecting(null)} />
      ) : null}
      {editing && engine && channel ? (
        <ChannelSheet
          channel={channel}
          onClose={() => setEditing(false)}
          onSave={(name, purpose) => engine.saveChannel({ id, name, purpose })}
          onArchive={() => engine.saveChannel({ id, archived: true })}
        />
      ) : null}
      {picking ? (
        <ModelPicker
          agentId="default"
          chatId={null}
          currentModel={agent?.model ?? ""}
          currentProvider={agent?.provider ?? ""}
          recent={[
            ...(agent?.model && agent.provider
              ? [{ model: agent.model, provider: agent.provider }]
              : []),
            ...recentSwitches(messages).filter(
              (item) =>
                item.model !== agent?.model || item.provider !== agent.provider,
            ),
          ]}
          load={loadModels}
          onSelect={(model, provider) =>
            switchModel({ model, provider, global: switchGlobal })
          }
          onClose={() => setPicking(false)}
        >
          <label className="channel-model-scope">
            <input
              type="checkbox"
              checked={switchGlobal}
              onChange={(event) => setSwitchGlobal(event.target.checked)}
            />
            Also for new conversations, on all platforms
          </label>
        </ModelPicker>
      ) : null}
    </div>
  );
}
