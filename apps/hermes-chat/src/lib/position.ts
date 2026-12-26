import type { ChatItem } from "./chat";

/** Ordinals (including zero) and channel seqs can both have gaps. */
export type Row = {
  id: number;
  incoming: boolean;
  digest?: string;
  pending?: boolean;
  streaming?: boolean;
  // Only for a locally completed answer, until it gets a bridge ordinal.
  provisionalDigest?: () => Promise<string>;
};
export type Anchor = Pick<Row, "id" | "digest"> & { offset: number };
export type Place = {
  anchor?: Anchor;
  // Only for agent chats. Channels use ChannelSeen, never a local copy.
  through?: number;
  digest?: string;
  pendingDigest?: string;
};

// Match the bridge's handoff digest. Never persist provisional row numbers
// as a read cursor: intervening tool and system records shift the ordinals.
async function assistantDigest(text: string) {
  const bytes = new TextEncoder().encode(JSON.stringify(["assistant", text]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}

export function resolvePlace(rows: Row[], place?: Place) {
  if (!place?.pendingDigest) return place;
  const match = rows.find(
    (row) =>
      row.id > (place.through ?? -1) && row.digest === place.pendingDigest,
  );
  return match
    ? { anchor: place.anchor, through: match.id, digest: match.digest }
    : place;
}

export function chatRows(items: ChatItem[]) {
  const rows: Row[] = [];
  const ids = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== "assistant" && item.kind !== "user") continue;
    // Provisional numbers are for layout only, not bridge cursors.
    const id = item.ordinal ?? (rows.at(-1)?.id ?? -1) + 1;
    ids.set(item.id, id);
    rows.push({
      id,
      incoming: item.kind === "assistant",
      digest: item.digest,
      provisionalDigest:
        item.ordinal === undefined &&
        item.kind === "assistant" &&
        !item.streaming
          ? () => assistantDigest(item.text)
          : undefined,
      pending: item.ordinal === undefined,
      streaming: item.kind === "assistant" && item.streaming,
    });
  }
  return { rows, ids };
}

export function unreadRows(rows: Row[], through: number) {
  return rows.filter((row) => row.incoming && row.id > through);
}

export type Opening = {
  target?: Anchor;
  divider?: number;
  older?: boolean;
  reset?: boolean;
};

export function opening(
  rows: Row[],
  place: Place | undefined,
  hasOlder: boolean,
  explicit?: number,
): Opening {
  const first = rows[0],
    last = rows.at(-1);
  if (!first || !last) return {};
  if (explicit !== undefined) {
    if (hasOlder && explicit < first.id) return { older: true };
    return rows.some((row) => row.id === explicit)
      ? { target: { id: explicit, offset: 0 } }
      : {};
  }
  const through = place?.through;
  if (!place || through === undefined) return { reset: true };
  if (through > last.id) return { reset: true };
  if (hasOlder && through < first.id) return { older: true };
  const previous = rows.find((row) => row.id === through);
  if (place.digest && previous?.digest !== place.digest) return { reset: true };
  const unread = unreadRows(rows, through)[0];
  const anchor = place.anchor;
  if (unread) {
    const resume =
      anchor?.id === unread.id &&
      anchor.offset > 0 &&
      (!anchor.digest || anchor.digest === unread.digest);
    return {
      divider: unread.id,
      target: resume ? anchor : { id: unread.id, offset: -76 },
    };
  }
  if (!anchor) return {};
  if (hasOlder && anchor.id < first.id) return { older: true };
  const row = rows.find((row) => row.id === anchor.id);
  return row && (!anchor.digest || anchor.digest === row.digest)
    ? { target: anchor }
    : {};
}

/** Advance a contiguous prefix, not every message before a search hit. */
export function readThrough(
  rows: Row[],
  through: number,
  height: number,
  foreground: boolean,
  bounds: (id: number) => { top: number; bottom: number } | undefined,
) {
  if (!foreground || height <= 0) return through;
  for (const row of rows) {
    if (row.id <= through || !row.incoming) continue;
    const box = bounds(row.id);
    if (
      row.streaming ||
      !box ||
      box.bottom <= 0 ||
      box.top >= box.bottom ||
      box.bottom > height + 1
    )
      break;
    through = row.id;
  }
  return through;
}
