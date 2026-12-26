import type { HermesChatClient } from "@contexcgi/client";
import {
  findArtifactRefs,
  HERMES_MAIN_CHANNEL_ID,
  matchesArtifactFilter,
  type HermesArtifact,
  type HermesArtifactFilter,
  type HermesChannel,
  type HermesChannelFile,
  type HermesChannelMessage,
} from "@contexcgi/protocol";

/** One channel, or one agent's conversations or a single one of them. */
export type ArtifactPlace =
  { channel: string } | { agentId: string; chatId?: string; title?: string };

export type ArtifactSearch = HermesArtifactFilter & { place?: ArtifactPlace };

/** What brings the list back to where it was left. */
export type ArtifactsView = ArtifactSearch & { shown: number; scroll: number };

/** A file from a conversation of the bridge, or from a channel. */
export type Artifact = HermesArtifact & {
  channel?: { id: string; name: string; archived: boolean; seq: number };
  /** Set for a channel's attachment. */
  attachment?: { messageId: string; index: number; file: HermesChannelFile };
};

/** The files in the given channel messages, newest first. */
export function channelArtifacts(
  messages: HermesChannelMessage[],
  channels: HermesChannel[],
): Artifact[] {
  const known = new Map(channels.map((channel) => [channel.id, channel]));
  return messages
    .flatMap((message) => {
      const { id, seq, from, at, files, text } = message;
      const place = message.channel ?? HERMES_MAIN_CHANNEL_ID;
      const channel = {
        id: place,
        name: known.get(place)?.name ?? place,
        archived: Boolean(known.get(place)?.archivedAt),
        seq,
      };
      return [
        ...files.map((file, index): Artifact => ({
          ...{ key: `channel:${id}:${index}`, name: file.name, from, at },
          ...{ mimeType: file.mimeType, sizeBytes: file.sizeBytes },
          ...{ state: "available", channel },
          attachment: { messageId: id, index, file },
        })),
        // Channels deliver files as attachments; only web images are in the text.
        ...findArtifactRefs(from, text).flatMap(({ name, url }): Artifact[] =>
          url
            ? [
                {
                  ...{ key: `channel:${id}:${url}`, name, from, at },
                  ...{ state: "link", url, channel },
                },
              ]
            : [],
        ),
      ];
    })
    .reverse();
}

export function filterArtifacts(items: Artifact[], search: ArtifactSearch) {
  const { place } = search;
  if (place && !("channel" in place)) return [];
  return items.filter(
    (item) =>
      (!place || item.channel?.id === place.channel) &&
      matchesArtifactFilter(item, search),
  );
}

type Source = {
  /** Missing for the media generated in the app. */
  agentId?: string;
  before?: number;
  latest?: number;
  /** Everything newer than this has been searched. */
  searchedTo: number;
  done: boolean;
  error?: string;
};

const unknownTool = (error: unknown) =>
  error instanceof Error &&
  /unknown tool|method not found|tool \S+ not found/i.test(error.message);

/**
 * One search through the bridge's conversations, a page at a time and as far as
 * the list needs it. Nothing of it is stored on the device.
 */
export class ConversationArtifacts {
  private readonly items = new Map<string, HermesArtifact>();
  private readonly sources: Source[];
  private readonly chatId?: string;
  private closed = false;
  private loading: Promise<void> | null = null;
  private refreshing: Promise<void> = Promise.resolve();
  /** The bridge is older than this search. */
  unsupported = false;

  constructor(
    readonly client: Pick<HermesChatClient, "listArtifacts">,
    agentIds: string[],
    private readonly search: ArtifactSearch,
    private readonly changed: () => void,
  ) {
    const { place } = search;
    const sources: (string | undefined)[] = !place
      ? [...agentIds, undefined]
      : "channel" in place
        ? []
        : [place.agentId];
    if (place && !("channel" in place)) this.chatId = place.chatId;
    this.sources = sources.map((agentId) => ({
      ...{ agentId, searchedTo: Infinity, done: false },
    }));
  }

  /** Every source has answered once, or cannot. */
  get started() {
    return this.sources.every(
      ({ latest, error }) => latest !== undefined || error,
    );
  }
  /** There is more that can be searched now. */
  get pending() {
    return this.open.length > 0;
  }
  get done() {
    return this.unsupported || this.sources.every(({ done }) => done);
  }
  get error() {
    return this.sources.find(({ error }) => error)?.error;
  }
  private get open() {
    return this.unsupported
      ? []
      : this.sources.filter(({ done, error }) => !done && !error);
  }
  /** Down to here nothing can be missing between the items. */
  get searchedTo() {
    return Math.max(
      -Infinity,
      ...this.open
        .filter(({ latest }) => latest !== undefined)
        .map(({ searchedTo }) => searchedTo),
    );
  }
  get busy() {
    return this.loading !== null;
  }
  list(): Artifact[] {
    return [...this.items.values()];
  }

  close() {
    this.closed = true;
  }

  private request(source: Source, before?: number, after?: number) {
    const { query, kind } = this.search;
    return this.client.listArtifacts({
      ...(source.agentId ? { agentId: source.agentId } : {}),
      ...(this.chatId ? { chatId: this.chatId } : {}),
      ...(query ? { query } : {}),
      ...(kind ? { kind } : {}),
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    });
  }

  private async page(source: Source) {
    try {
      const page = await this.request(source, source.before);
      if (this.closed) return;
      for (const item of page.items) this.items.set(item.key, item);
      source.latest ??= page.latest;
      source.before = page.nextBefore;
      source.done = page.nextBefore === undefined;
      source.searchedTo = Math.min(
        source.searchedTo,
        page.searchedTo ?? page.items.at(-1)?.at ?? Infinity,
      );
    } catch (error) {
      if (this.closed) return;
      if (unknownTool(error)) this.unsupported = true;
      else
        source.error = error instanceof Error ? error.message : String(error);
    }
  }

  /** Search further back where the least has been searched so far. */
  more(): Promise<void> {
    if (this.closed || this.loading) return this.loading ?? Promise.resolve();
    const fresh = this.open.filter(({ latest }) => latest === undefined);
    const next = fresh.length
      ? fresh
      : this.open.sort((a, b) => b.searchedTo - a.searchedTo).slice(0, 1);
    if (!next.length) return Promise.resolve();
    this.loading = Promise.all(next.map((source) => this.page(source))).then(
      () => {
        this.loading = null;
        if (!this.closed) this.changed();
      },
    );
    this.changed();
    return this.loading;
  }

  retry() {
    for (const source of this.sources) source.error = undefined;
    void this.more();
  }

  /** Get what came since, from one agent or from all. */
  refresh(agentId?: string): Promise<void> {
    this.refreshing = this.refreshing.then(async () => {
      for (const source of this.sources) {
        if (this.closed || this.unsupported) return;
        if (source.latest === undefined) continue;
        if (agentId && source.agentId !== agentId) continue;
        try {
          const added: HermesArtifact[] = [];
          let latest: number | undefined;
          let before: number | undefined;
          do {
            const page = await this.request(source, before, source.latest);
            added.push(...page.items);
            latest ??= page.latest;
            before = page.nextBefore;
          } while (before !== undefined && !this.closed);
          if (this.closed) return;
          for (const item of added) this.items.set(item.key, item);
          source.latest = Math.max(source.latest, latest);
        } catch {
          // The next event asks for the same range again.
        }
      }
      if (!this.closed) this.changed();
    });
    return this.refreshing;
  }
}

/** Both parts in one list, newest first, as far as it is complete. */
export function mergeArtifacts(
  local: Artifact[],
  remote: Artifact[],
  searchedTo: number,
): Artifact[] {
  return [...local, ...remote]
    .filter(({ at }) => at >= searchedTo)
    .sort((a, b) => b.at - a.at);
}
