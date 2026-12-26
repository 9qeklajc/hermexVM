/**
 * Files across all conversations. Channels are mirrored in full by the app, so
 * this tool only covers what the app has no copy of: Hermes' own conversations
 * and the media generated in the app.
 */
export const HERMES_ARTIFACTS_LIST_TOOL_NAME = "hermes.artifacts.list";

export const HERMES_ARTIFACT_KINDS = [
  "image",
  "video",
  "audio",
  "document",
  "other",
] as const;
export type HermesArtifactKind = (typeof HERMES_ARTIFACT_KINDS)[number];

/** `query` and `kind` as the app's search has them. */
export type HermesArtifactFilter = {
  /** Words that must all be in the file name, in any order. */
  query?: string;
  kind?: HermesArtifactKind;
};

export type HermesArtifactsInput = HermesArtifactFilter & {
  /** One profile's conversations; without it, the media generated in the app. */
  agentId?: string;
  /** Only this conversation, whichever part of it the id names. */
  chatId?: string;
  /** `nextBefore` of the previous, newer page. */
  before?: number;
  /** `latest` of an earlier answer, to get only what came since. */
  after?: number;
  limit?: number;
};

export type HermesArtifact = {
  /** The same for every copy Hermes keeps of one message. */
  key: string;
  name: string;
  from: "client" | "agent";
  /** Epoch ms. */
  at: number;
  mimeType?: string;
  sizeBytes?: number;
  /**
   * `available`: `fileId` can be downloaded. `missing`: it was deleted or has
   * expired. `host`: it lies outside the folder the bridge shares, so only its
   * name is known. `link`: `url` is on the web.
   */
  state: "available" | "missing" | "host" | "link";
  fileId?: string;
  url?: string;
  /** Absent for media generated in the app, which belongs to no conversation. */
  chat?: {
    agentId: string;
    /** Opens the conversation where it goes on now. */
    chatId: string;
    title: string;
    source: string;
    archived?: boolean;
  };
  /** Finds the message in the history: by its digest, else by this text. */
  find?: { digest: string; text: string };
};

export type HermesArtifactsResult = {
  /** Newest first. May be empty although older pages have some. */
  items: HermesArtifact[];
  /** Present while there is older history to search. */
  nextBefore?: number;
  /** How far back this page searched, in epoch ms; absent if unknown. */
  searchedTo?: number;
  /** Cursor for `after`. */
  latest: number;
};

const EXTENSIONS: [HermesArtifactKind, RegExp][] = [
  ["image", /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif|avif|tiff?)$/i],
  ["video", /\.(mp4|m4v|mov|mkv|webm|avi|3gp)$/i],
  ["audio", /\.(mp3|m4a|wav|ogg|oga|opus|flac|aac|amr)$/i],
  [
    "document",
    /\.(pdf|docx?|odt|rtf|txt|md|epub|xlsx?|ods|csv|tsv|pptx?|odp|html?|json|ya?ml|xml|log)$/i,
  ],
];

export function hermesArtifactKind(
  name: string,
  mimeType = "",
): HermesArtifactKind {
  const main = /^(image|video|audio)\//i.exec(mimeType)?.[1]?.toLowerCase();
  if (main) return main as HermesArtifactKind;
  return (
    EXTENSIONS.find(([, pattern]) => pattern.test(name))?.[0] ??
    (/^text\/|^application\/pdf$/i.test(mimeType) ? "document" : "other")
  );
}

const folded = (text: string) => text.normalize("NFKC").toLowerCase();

export function matchesArtifactFilter(
  { name, mimeType }: { name: string; mimeType?: string },
  { query, kind }: HermesArtifactFilter,
): boolean {
  if (kind && hermesArtifactKind(name, mimeType) !== kind) return false;
  const text = folded(name);
  return folded(query ?? "")
    .split(/\s+/)
    .every((word) => text.includes(word));
}

/** One file a message refers to in its text, by exactly one of the last three. */
export type HermesArtifactRef = {
  /** As it stands in the message. */
  text: string;
  name: string;
  sizeBytes?: number;
  /** On the bridge's machine, or the id of an upload. */
  path?: string;
  fileId?: string;
  url?: string;
};

/** Every reference contains one of these, so other messages can be skipped. */
export const HERMES_ARTIFACT_MARKERS = [
  "[file: ",
  "MEDIA:",
  "hermex-file://",
  "](http",
  "[The user sent ",
  "[User sent ",
  "@image:",
] as const;

const NAME_CHARS = 200;
const PATH_CHARS = 1_000;
/** `![alt](target)` and `[text](target)`; code first, as it is not a reference. */
const LINK =
  /`[^`]+`|(!?)\[([^[\]]*)\]\(\s*((?:https?|hermex-file):\/\/[^\s)]{1,4096})\s*\)/gi;
const MEDIA = /MEDIA:\s*(?=[`"'/~]|[a-z]:[/\\])/gi;
const DELIVERED =
  /^.*?\.(?:png|jpe?g|gif|webp|bmp|tiff|svg|mp4|mov|avi|mkv|webm|3gp|mp3|wav|ogg|opus|m4a|flac|pdf|docx?|odt|rtf|txt|md|epub|xlsx?|ods|csv|tsv|json|xml|ya?ml|pptx?|odp|zip|tar\.gz|tar|gz|tgz|7z|rar|apk|html?)(?![\w/])/i;
/** What the app writes for an upload, and Hermes for files of other platforms. */
const SENT: RegExp[] = [
  /^\[file: (?<name>.+) \((?<size>\d+) bytes\) at (?<path>.+)\]$/,
  /^\[The user sent an? [^:']{1,60}: '(?<name>[^\n]+?)'\. .{0,80}?saved at: (?<path>.+?)(?:\. (?:Its|To) |\])/,
  /^\[The user sent a voice message: (?<path>\/.+?)(?: \(duration: [^)]*\))?\]$/,
  /^\[User sent (?:an image|audio|a video|a file): (?<path>\/.+)\]$/,
  /^@image:(?<path>`[^`]+`|"[^"]+"|'[^']+'|\S+)$/,
];

function clean(name: string): string {
  return (
    name
      .replace(/\p{Cc}/gu, " ")
      .trim()
      .slice(0, NAME_CHARS) || "file"
  );
}
const leaf = (path: string) => path.split(/[\\/]/).at(-1) ?? "";
const unquoted = (path: string) =>
  /^([`"']).*\1$/.test(path) ? path.slice(1, -1) : path;

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function linked(link: RegExpExecArray): HermesArtifactRef | null {
  const [text, image, label = "", target] = link;
  if (!target) return null;
  if (/^hermex-file:/i.test(target)) {
    const fileId = decoded(target.slice("hermex-file://".length));
    return { text, name: clean(leaf(fileId)), fileId };
  }
  // An ordinary link is not a file; one shown as an image is.
  if (!image) return null;
  const last = decoded(leaf(target.replace(/[?#].*$/, "")));
  const name = clean(/\.\w+$/.test(last) ? last : label || last);
  return { text, name, url: target };
}

/** The path after `MEDIA:`, which Hermes delivers as a file. */
function deliveredPath(rest: string): string {
  const quoted = /^(?:`[^`]+`|"[^"]+"|'[^']+')/.exec(rest)?.[0];
  if (quoted) return unquoted(quoted);
  const word = /^[^\s`"'<>]+/.exec(rest)?.[0] ?? "";
  const bare = word.replace(/[*_.,;:!?)\]}]+$/, "");
  // Only a path that ends too early can go on after a space.
  if (/\.\w+$/.test(leaf(bare))) return bare;
  return DELIVERED.exec(rest)?.[0] ?? bare;
}

/**
 * The files a message refers to, each once. Quotes and code blocks repeat or
 * describe references, so they do not count.
 */
export function findArtifactRefs(
  from: HermesArtifact["from"],
  text: string,
): HermesArtifactRef[] {
  const refs = new Map<string, HermesArtifactRef>();
  const add = (ref: HermesArtifactRef | null) => {
    const key = ref && (ref.fileId ?? ref.path ?? ref.url);
    if (key && !refs.has(key)) refs.set(key, ref);
  };
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced || line.startsWith("```") || line.startsWith(">")) continue;
    if (!HERMES_ARTIFACT_MARKERS.some((marker) => line.includes(marker)))
      continue;
    if (from === "client")
      for (const pattern of SENT) {
        const { name, size, path = "" } = pattern.exec(line)?.groups ?? {};
        if (!path) continue;
        add({
          text: line,
          name: clean(name ?? leaf(unquoted(path))),
          path: unquoted(path),
          ...(size ? { sizeBytes: Number(size) } : {}),
        });
        break;
      }
    for (const link of line.matchAll(LINK)) add(linked(link));
    if (from === "agent")
      for (const media of line.matchAll(MEDIA)) {
        const start = media.index + media[0].length;
        const rest = line.slice(start, start + PATH_CHARS);
        const path = deliveredPath(rest.split("MEDIA:")[0]!);
        const text = line.slice(media.index, start + path.length);
        if (leaf(path)) add({ text, name: clean(leaf(path)), path });
      }
  }
  return [...refs.values()];
}
