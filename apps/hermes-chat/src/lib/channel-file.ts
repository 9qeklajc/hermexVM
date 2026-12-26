import { Directory, Filesystem } from "@capacitor/filesystem";
import {
  DirectUnavailableError,
  type HermesChatClient,
  type HermesTransferRoute,
} from "@contexcgi/client";
import type {
  HermesChannelFile,
  HermesDirectTarget,
  HermesDirectTicket,
} from "@contexcgi/protocol";
import { REPLACED, untilReplaced } from "./channel";
import { channelNative } from "./channel-native";
import { downloadDirect } from "./direct";

export const CHANNEL_RANGE_BYTES = 36 * 1024;
export const CHANNEL_AUTO_IMAGE_BYTES = 5 * 1024 * 1024;

export type LocalChannelFile = { path: string; uri: string };
/** A channel attachment, or a file that the bridge offers in a chat. */
export type RemoteFile = Exclude<HermesDirectTarget, { kind: "upload" }>;
export type FileProgress = (bytes: number, route?: HermesTransferRoute) => void;
type FileConnection = {
  client: Pick<
    HermesChatClient,
    "readChannelFile" | "readFile" | "directRoute"
  >;
  signal: AbortSignal;
};
type ChannelDisk = {
  stat(path: string): Promise<{ size: number; uri: string } | null>;
  create(path: string): Promise<unknown>;
  append(path: string, data: string): Promise<unknown>;
  remove(path: string): Promise<unknown>;
  hash(path: string): Promise<string>;
  rename(from: string, to: string): Promise<unknown>;
  /** Appends from `offset` to the end over the direct path. */
  fetch(
    ticket: HermesDirectTicket,
    file: { path: string; offset: number; sizeBytes: number },
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ): Promise<unknown>;
};

const nativeDisk: ChannelDisk = {
  async stat(path) {
    try {
      return await Filesystem.stat({ path, directory: Directory.Cache });
    } catch (error) {
      if ((error as { code?: string } | null)?.code === "OS-PLUG-FILE-0008")
        return null;
      throw error;
    }
  },
  create: (path) =>
    Filesystem.writeFile({
      path,
      data: "",
      directory: Directory.Cache,
      recursive: true,
    }),
  append: (path, data) =>
    Filesystem.appendFile({ path, data, directory: Directory.Cache }),
  remove: (path) => Filesystem.deleteFile({ path, directory: Directory.Cache }),
  hash: async (path) => (await channelNative.hashFile({ path })).sha256,
  rename: (from, to) =>
    Filesystem.rename({ from, to, directory: Directory.Cache }),
  fetch: downloadDirect,
};

export function sanitizeChannelFilename(name: string) {
  return (
    (name.split(/[\\/]/).at(-1) ?? "")
      .trim()
      .replace(/[^a-zA-Z0-9._ -]/g, "_")
      .replace(/^\.+|[. ]+$/g, "")
      .slice(0, 120) || "attachment"
  );
}

function filePath(namespace: string, file: HermesChannelFile) {
  if (
    !/^[\da-f]{64}$/i.test(file.sha256) ||
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes < 0 ||
    file.sizeBytes > 256 * 1024 * 1024
  ) {
    throw new Error("Invalid channel attachment");
  }
  return `channel/${namespace}/${file.sha256.toLowerCase()}-${file.sizeBytes}/${sanitizeChannelFilename(file.name)}`;
}

export async function cachedChannelFile(
  namespace: string,
  file: HermesChannelFile,
  disk = nativeDisk,
): Promise<LocalChannelFile | null> {
  const path = filePath(namespace, file);
  const cached = await disk.stat(path);
  return cached?.size === file.sizeBytes ? { path, uri: cached.uri } : null;
}

function readSlice(
  { client, signal }: FileConnection,
  from: RemoteFile,
  offsetBytes: number,
  lengthBytes: number,
) {
  const range = { offsetBytes, lengthBytes };
  return untilReplaced(
    from.kind === "channel"
      ? client.readChannelFile({
          messageId: from.messageId,
          index: from.index,
          ...range,
        })
      : client.readFile({ id: from.id, ...range }),
    signal,
  );
}

export async function streamChannelFile(
  connection: FileConnection,
  namespace: string,
  from: RemoteFile,
  file: HermesChannelFile,
  progress: FileProgress,
  disk = nativeDisk,
): Promise<LocalChannelFile> {
  const { client, signal } = connection;
  const path = filePath(namespace, file);
  const cached = await cachedChannelFile(namespace, file, disk);
  if (cached) return cached;
  // The dot prefix reserves a name that remote filenames cannot collide with.
  const part = path.replace(/\/([^/]+)$/, "/.$1.part");
  /** What is on disk is the only truth about how far a transfer came. */
  const resume = async () => {
    const size = (await disk.stat(part))?.size;
    if (size !== undefined && size <= file.sizeBytes) return size;
    await disk.create(part);
    return 0;
  };
  let route = client.directRoute(from);
  let direct = false;
  let offset = await resume();
  progress(offset);
  for (;;) {
    while (offset < file.sizeBytes) {
      const ticket = await route?.next(file.sizeBytes - offset);
      if (ticket) {
        const target = { path: part, offset, sizeBytes: file.sizeBytes };
        direct = true;
        try {
          await disk.fetch(ticket, target, signal, (bytes) =>
            progress(bytes, "fips"),
          );
          route!.worked();
        } catch (cause) {
          route!.failed(cause);
        }
        if (signal.aborted) throw new Error(REPLACED);
        offset = await resume();
        progress(offset, "fips");
        continue;
      }
      const length = Math.min(CHANNEL_RANGE_BYTES, file.sizeBytes - offset);
      const range = await readSlice(connection, from, offset, length);
      if (
        range.offsetBytes !== offset ||
        range.sizeBytes !== file.sizeBytes ||
        range.contentBase64.length > 4 * Math.ceil(length / 3)
      ) {
        throw new Error("Invalid attachment range");
      }
      const bytes = atob(range.contentBase64).length;
      if (bytes === 0 || bytes > length)
        throw new Error("Invalid attachment range");
      await disk.append(part, range.contentBase64);
      offset += bytes;
      progress(offset, "contextvm");
    }
    // Android reads the part with a small buffer; no bytes cross into the WebView.
    if ((await disk.hash(part)) === file.sha256.toLowerCase()) break;
    await disk.remove(part);
    if (!direct || route?.required)
      throw new Error(
        "Attachment checksum did not match. Try downloading it again.",
      );
    // Which bytes are wrong is unknown, so take all of them the other way.
    route = undefined;
    direct = false;
    offset = await resume();
  }
  await disk.rename(part, path);
  const complete = await cachedChannelFile(namespace, file, disk);
  if (!complete) throw new Error("Could not save attachment");
  return complete;
}

/** The bridge answered that it does not have the file (any more). */
const GONE =
  /file not found|attachment not found|ENOENT|Incomplete channel attachment/i;
export const FILE_GONE =
  "This file is no longer on the bridge. It was deleted or has expired.";
export const isFileGone = (cause: unknown) =>
  cause instanceof Error && GONE.test(cause.message);

/** Words for the user when a download failed. */
export function downloadError(cause: unknown): string {
  if (isFileGone(cause)) return FILE_GONE;
  return cause instanceof DirectUnavailableError ||
    (cause instanceof Error && cause.message.startsWith("Attachment checksum"))
    ? cause.message
    : "Download interrupted. Try again to resume.";
}

type Transfer = {
  connection: FileConnection;
  done: Promise<LocalChannelFile>;
  listeners: Set<FileProgress>;
  bytes: number;
  route?: HermesTransferRoute;
};
const transfers = new Map<string, Transfer>();

export async function downloadChannelFile(
  connection: FileConnection,
  namespace: string,
  from: RemoteFile,
  file: HermesChannelFile,
  progress: FileProgress,
  disk = nativeDisk,
) {
  const key = filePath(namespace, file);
  let transfer = transfers.get(key);
  while (transfer && transfer.connection !== connection) {
    // Only one writer may touch the partial file; a replaced one stops promptly.
    await transfer.done.catch(() => {});
    transfer = transfers.get(key);
  }
  if (!transfer) {
    const listeners = new Set<FileProgress>();
    const current: Transfer = {
      connection,
      bytes: 0,
      listeners,
      done: streamChannelFile(
        connection,
        namespace,
        from,
        file,
        (bytes, route) => {
          current.bytes = bytes;
          current.route = route;
          for (const listener of listeners) listener(bytes, route);
        },
        disk,
      ).finally(() => transfers.delete(key)),
    };
    transfer = current;
    transfers.set(key, transfer);
  }
  transfer.listeners.add(progress);
  progress(transfer.bytes, transfer.route);
  try {
    return await transfer.done;
  } finally {
    transfer.listeners.delete(progress);
  }
}

/** Delete one namespace's downloads, or all of them when none is given. */
export async function deleteChannelFiles(namespace?: string) {
  const path = namespace ? `channel/${namespace}` : "channel";
  // Its connection is already being replaced; let the last write finish first.
  await Promise.allSettled(
    [...transfers]
      .filter(([key]) => key.startsWith(`${path}/`))
      .map(([, transfer]) => transfer.done),
  );
  if (await nativeDisk.stat(path)) {
    await Filesystem.rmdir({
      path,
      directory: Directory.Cache,
      recursive: true,
    });
  }
}
