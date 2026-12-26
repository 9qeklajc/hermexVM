import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useQuery } from "@tanstack/react-query";
import {
  HERMES_ARTIFACT_KINDS,
  type HermesArtifactKind,
  type HermesChannelMessage,
} from "@contexcgi/protocol";
import { ArtifactSheet, artifactPlace } from "../components/ArtifactSheet";
import {
  ATTACHMENT_ICONS,
  attachmentKind,
  formatFileSize,
} from "../components/AttachmentChips";
import { TabBar } from "../components/TabBar";
import {
  EmptyState,
  HermesMark,
  SettingsButton,
  TopBar,
} from "../components/ui";
import {
  channelArtifacts,
  ConversationArtifacts,
  filterArtifacts,
  mergeArtifacts,
  type Artifact,
  type ArtifactPlace,
  type ArtifactSearch,
  type ArtifactsView,
} from "../lib/artifacts";
import { channelList, type ChannelSync } from "../lib/channel";
import { useChannel } from "../lib/channel-context";
import { displayAgentName } from "../lib/chat";
import { queryKeys } from "../lib/query";
import { useActivity, useConnectionState, useNav } from "../lib/store";

const PAGE = 40;
const TYPING_MS = 350;
const KIND_LABELS: Record<HermesArtifactKind, string> = {
  image: "Images",
  video: "Videos",
  audio: "Audio",
  document: "Documents",
  other: "Other",
};
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** The files in this device's copy of the channels, kept up to date. */
function useChannelFiles(
  engine: ChannelSync | null,
  cursor: { storeId: string; seq: number } | null,
): HermesChannelMessage[] {
  type Known = {
    engine: ChannelSync;
    storeId: string;
    seq: number;
    messages: HermesChannelMessage[];
  };
  const [known, setKnown] = useState<Known | null>(null);
  const latest = useRef<Known | null>(null);
  const storeId = cursor?.storeId;
  const seq = cursor?.seq ?? 0;
  useEffect(() => {
    if (!engine || !storeId) return;
    let stale = false;
    const before = latest.current;
    const start =
      before?.engine === engine && before.storeId === storeId
        ? before
        : { seq: 0, messages: [] };
    void engine
      .messagesWithFiles(start.seq, seq)
      .then((added) => {
        if (stale) return;
        const messages = added.length
          ? [...start.messages, ...added]
          : start.messages;
        latest.current = { engine, storeId, seq, messages };
        setKnown(latest.current);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [engine, seq, storeId]);
  // Never show the files of the bridge or identity that was active before.
  return useMemo(
    () =>
      known && known.engine === engine && known.storeId === storeId
        ? known.messages
        : [],
    [engine, known, storeId],
  );
}

/** One search of the bridge's conversations; null while there is no bridge. */
function useConversationFiles(search: ArtifactSearch, agentIds: string[]) {
  const { client } = useConnectionState();
  const { namespace } = useChannel();
  const activity = useActivity();
  const [, changed] = useReducer((count: number) => count + 1, 0);
  const [current, setCurrent] = useState<{
    files: ConversationArtifacts;
    key: string;
  } | null>(null);
  const agents = agentIds.join("\n");
  const key = JSON.stringify([namespace, search, agents]);
  /** Stays on screen until the search on a new connection is as far. */
  const [previous, setPrevious] = useState<typeof current>(null);

  useEffect(() => {
    if (!client || !agents) {
      setCurrent(null);
      setPrevious(null);
      return;
    }
    const files = new ConversationArtifacts(
      client,
      agents.split("\n"),
      search,
      changed,
    );
    setCurrent((before) => {
      setPrevious(before?.key === key ? before : null);
      return { files, key };
    });
    return () => files.close();
    // `key` stands for `search` and `agents`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key]);

  const files = client && current?.key === key ? current.files : null;
  const { lastCompleted, snapshotSeq } = activity;
  const handled = useRef(lastCompleted?.seq ?? 0);
  useEffect(() => {
    if (!files || !lastCompleted || lastCompleted.seq <= handled.current)
      return;
    handled.current = lastCompleted.seq;
    void files.refresh(lastCompleted.agentId);
  }, [files, lastCompleted]);
  useEffect(() => {
    void files?.refresh();
  }, [files, snapshotSeq]);

  return {
    files,
    previous: files && previous?.key === key ? previous.files : null,
    settled: () => setPrevious(null),
  };
}

const placeValue = (place?: ArtifactPlace) =>
  !place
    ? ""
    : JSON.stringify(
        "channel" in place
          ? { channel: place.channel }
          : { agentId: place.agentId, chatId: place.chatId },
      );

function PlaceSelect({
  place,
  agents,
  chats,
  onChange,
}: {
  place?: ArtifactPlace;
  agents: { id: string; name: string }[];
  chats: ArtifactPlace[];
  onChange: (place?: ArtifactPlace) => void;
}) {
  const { state } = useChannel();
  const { active, archived } = channelList(state);
  const known = new Map<string, ArtifactPlace>();
  const option = (value: ArtifactPlace, label: string) => {
    const key = placeValue(value);
    known.set(key, value);
    return (
      <option key={key} value={key}>
        {label}
      </option>
    );
  };
  const title = (chat: ArtifactPlace) =>
    ("title" in chat && chat.title) || "Untitled chat";
  return (
    <select
      aria-label="Chat"
      value={placeValue(place)}
      onChange={(event) => onChange(known.get(event.target.value))}
    >
      <option value="">All chats</option>
      <optgroup label="Channels">
        {active.map(({ id, name }) => option({ channel: id }, name))}
        {archived.map(({ id, name }) =>
          option({ channel: id }, `${name} (archived)`),
        )}
      </optgroup>
      {agents.length ? (
        <optgroup label="Agents">
          {agents.map(({ id, name }) =>
            option({ agentId: id }, `All chats with ${name}`),
          )}
        </optgroup>
      ) : null}
      {chats.length ? (
        <optgroup label="Agent chats">
          {chats.map((chat) => option(chat, title(chat)))}
        </optgroup>
      ) : null}
    </select>
  );
}

function ArtifactRow({ item, onOpen }: { item: Artifact; onOpen: () => void }) {
  const archived = item.channel?.archived || item.chat?.archived;
  const note =
    item.state === "missing"
      ? "No longer available"
      : item.state === "host"
        ? "Only on the bridge’s computer"
        : item.state === "link"
          ? "Web link"
          : item.sizeBytes === undefined
            ? ""
            : formatFileSize(item.sizeBytes);
  const unusable = item.state === "missing" || item.state === "host";
  return (
    <li>
      <button
        type="button"
        className={`row artifact-row${unusable ? " unavailable" : ""}`}
        onClick={onOpen}
      >
        <span className="artifact-icon" aria-hidden>
          {ATTACHMENT_ICONS[attachmentKind(item.name, item.mimeType)]}
        </span>
        <span className="row-body">
          <span className="row-top">
            <span className="row-title">{item.name}</span>
            <time
              className="row-time"
              dateTime={new Date(item.at).toISOString()}
            >
              {day.format(item.at)}
            </time>
          </span>
          <span className="artifact-meta artifact-state">
            {item.from === "client" ? "Sent" : "Received"}
            {note ? ` · ${note}` : ""}
          </span>
          <span className="artifact-meta">
            {artifactPlace(item)}
            {archived ? " · archived" : ""}
          </span>
        </span>
      </button>
    </li>
  );
}

/** Every file sent or received in any channel or agent chat. */
export function ArtifactsScreen({ view }: { view?: ArtifactsView }) {
  const nav = useNav();
  const { client, activeBridgeId, activeBridgeName } = useConnectionState();
  const { engine, namespace, state } = useChannel();
  const [typed, setTyped] = useState(view?.query ?? "");
  const [query, setQuery] = useState(typed);
  const [kind, setKind] = useState(view?.kind);
  const [place, setPlace] = useState(view?.place);
  const [shown, setShown] = useState(view?.shown ?? PAGE);
  const [opened, setOpened] = useState<Artifact | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const restoring = useRef(view?.scroll ?? 0);

  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), TYPING_MS);
    return () => clearTimeout(timer);
  }, [typed]);

  const agentsQuery = useQuery({
    queryKey: queryKeys.agents(activeBridgeId ?? "unconfigured"),
    queryFn: () => client!.listAgents(),
    enabled: Boolean(client && activeBridgeId),
  });
  const agents = useMemo(() => agentsQuery.data ?? [], [agentsQuery.data]);
  const search = useMemo<ArtifactSearch>(
    () => ({ query, kind, place }),
    [kind, place, query],
  );
  const { files, previous, settled } = useConversationFiles(
    search,
    useMemo(() => agents.map(({ id }) => id), [agents]),
  );
  const messages = useChannelFiles(engine, state.cursor);
  const local = useMemo(
    () => filterArtifacts(channelArtifacts(messages, state.channels), search),
    [messages, search, state.channels],
  );
  const together = (from: ConversationArtifacts | null) =>
    mergeArtifacts(local, from?.list() ?? [], from?.searchedTo ?? -Infinity);
  const own = together(files);
  const caughtUp = !files?.pending || own.length >= shown;
  const items = previous && !caughtUp ? together(previous) : own;
  const visible = items.slice(0, shown);
  const more = items.length > shown || Boolean(files && !files.done);

  // Search as far back as the list needs, but no further.
  const busy = files?.busy ?? false;
  const wanted = files?.pending && (!files.started || own.length < shown);
  useEffect(() => {
    if (wanted && !busy) void files?.more();
  });
  useEffect(() => {
    if (previous && caughtUp) settled();
  });

  useLayoutEffect(() => {
    const node = list.current;
    if (!restoring.current || !node) return;
    node.scrollTop = restoring.current;
    if (node.scrollTop >= restoring.current - 1 || caughtUp)
      restoring.current = 0;
  }, [caughtUp, visible.length]);

  /** Chats with files that have come up on this connection. */
  const [chats, setChats] = useState<ReadonlyMap<string, ArtifactPlace>>(
    new Map(),
  );
  useEffect(() => setChats(new Map()), [client, namespace]);
  const listed = files?.list();
  useEffect(() => {
    const added = (listed ?? []).flatMap(({ chat }) => {
      if (!chat) return [];
      const { agentId, chatId, title } = chat;
      const value = { agentId, chatId, title };
      return chats.has(placeValue(value)) ? [] : [value];
    });
    if (added.length)
      setChats(
        new Map([
          ...chats,
          ...added.map((chat) => [placeValue(chat), chat] as const),
        ]),
      );
  }, [chats, listed]);
  const chatOptions = [...chats.values()];
  if (place && "chatId" in place && !chats.has(placeValue(place)))
    chatOptions.unshift(place);

  function restart(change: () => void) {
    change();
    setShown(PAGE);
    restoring.current = 0;
    list.current?.scrollTo?.({ top: 0 });
  }

  const close = useCallback(() => setOpened(null), []);

  function show({ channel, chat, find }: Artifact) {
    nav.replaceTop({
      kind: "artifacts",
      view: { ...search, shown, scroll: list.current?.scrollTop ?? 0 },
    });
    if (channel)
      nav.push({ kind: "channel", channel: channel.id, seq: channel.seq });
    else if (chat)
      nav.push({
        kind: "chat",
        agentId: chat.agentId,
        agentName:
          agents.find(({ id }) => id === chat.agentId)?.name ??
          displayAgentName(chat.agentId),
        chatId: chat.chatId,
        title: chat.title || "Conversation",
        find,
      });
  }

  const only = (item: Artifact): ArtifactPlace | undefined =>
    item.channel
      ? { channel: item.channel.id }
      : item.chat && {
          agentId: item.chat.agentId,
          chatId: item.chat.chatId,
          title: item.chat.title,
        };
  const channelsLoading =
    Boolean(state.connection) &&
    state.availability !== "unavailable" &&
    !state.complete;
  const needsBridge = !place || !("channel" in place);
  const searching =
    needsBridge &&
    Boolean(client) &&
    (agentsQuery.isPending || Boolean(wanted));
  const failed = needsBridge && (files?.error || agentsQuery.isError);
  const searchedTo = files?.searchedTo ?? -Infinity;
  const filtered = Boolean(query || kind || place);
  const notes = [
    !client && needsBridge
      ? "Offline: files from agent chats are listed when the bridge is connected."
      : null,
    client && needsBridge && files?.unsupported
      ? "This bridge does not list files from agent chats yet. Update the bridge to include them."
      : null,
    channelsLoading ? "Still loading older channel messages…" : null,
  ].filter((note) => note !== null);

  return (
    <div className="screen artifacts-screen">
      <TopBar
        title="Artifacts"
        subtitle={activeBridgeName ?? undefined}
        leading={
          <div className="topbar-logo">
            <HermesMark size={28} />
          </div>
        }
        trailing={<SettingsButton />}
      />
      <div className="artifact-filters">
        <input
          type="search"
          aria-label="Search files by name"
          placeholder="Search by file name"
          value={typed}
          maxLength={200}
          onChange={(event) =>
            restart(() => setTyped(event.currentTarget.value))
          }
        />
        <PlaceSelect
          place={place}
          agents={agents}
          chats={chatOptions}
          onChange={(next) => restart(() => setPlace(next))}
        />
        <div className="artifact-kinds" role="group" aria-label="File type">
          {[undefined, ...HERMES_ARTIFACT_KINDS].map((value) => (
            <button
              type="button"
              key={value ?? "all"}
              aria-pressed={kind === value}
              onClick={() => restart(() => setKind(value))}
            >
              {value ? KIND_LABELS[value] : "All"}
            </button>
          ))}
        </div>
      </div>
      <div
        className="list"
        ref={list}
        onScroll={(event) => {
          const node = event.currentTarget;
          const left = node.scrollHeight - node.clientHeight - node.scrollTop;
          if (left <= 240 && more && visible.length >= shown)
            setShown((count) => count + PAGE);
        }}
      >
        {notes.map((note) => (
          <p className="artifact-note" key={note} role="status">
            {note}
          </p>
        ))}
        {visible.length ? (
          <ul className="artifact-list" aria-label="Files">
            {visible.map((item) => (
              <ArtifactRow
                key={item.key}
                item={item}
                onOpen={() => setOpened(item)}
              />
            ))}
          </ul>
        ) : null}
        {failed ? (
          <p className="artifact-note" role="alert">
            Some agent chats could not be searched.{" "}
            <button
              type="button"
              className="button secondary compact"
              onClick={() => {
                if (agentsQuery.isError) void agentsQuery.refetch();
                files?.retry();
              }}
            >
              Retry
            </button>
          </p>
        ) : searching ? (
          <p className="artifact-note" role="status">
            Searching agent chats…
            {Number.isFinite(searchedTo)
              ? ` Back to ${day.format(searchedTo)}`
              : ""}
          </p>
        ) : !visible.length && !channelsLoading ? (
          <EmptyState
            title={
              filtered
                ? "No matching files"
                : notes.length
                  ? "No files on this device"
                  : "No files yet"
            }
            hint={
              filtered
                ? "Try another name, type or chat."
                : "Files that you or an agent send appear here."
            }
          />
        ) : !more && !notes.length ? (
          <p className="artifact-note">
            That is everything. Files of deleted chats and undone messages are
            not listed, and a bridge can delete uploads.
          </p>
        ) : null}
      </div>
      <TabBar current="artifacts" />
      {opened && namespace ? (
        <ArtifactSheet
          key={opened.key}
          item={opened}
          client={client}
          connection={state.connection}
          namespace={namespace}
          onClose={close}
          onShow={
            opened.channel || (opened.chat && client)
              ? () => show(opened)
              : undefined
          }
          onOnly={
            only(opened) && placeValue(only(opened)) !== placeValue(place)
              ? () => {
                  restart(() => setPlace(only(opened)));
                  close();
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
