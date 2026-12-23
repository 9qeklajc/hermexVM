import { Directory, Filesystem } from "@capacitor/filesystem";
import type { HermesChatClient } from "@contexcgi/client";
import type { HermesChannelFile } from "@contexcgi/protocol";
import { channelNative } from "./channel-native";

export const CHANNEL_RANGE_BYTES = 36 * 1024;
export const CHANNEL_AUTO_IMAGE_BYTES = 5 * 1024 * 1024;

type ChannelFileClient = Pick<HermesChatClient, "readChannelFile">;
export type LocalChannelFile = { path: string; uri: string };
type ChannelDisk = {
  stat(path: string): Promise<{ size: number; uri: string } | null>;
  create(path: string): Promise<unknown>;
  append(path: string, data: string): Promise<unknown>;
  remove(path: string): Promise<unknown>;
  hash(path: string): Promise<string>;
  rename(from: string, to: string): Promise<unknown>;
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

function filePath(file: HermesChannelFile) {
  if (
    !/^[\da-f]{64}$/i.test(file.sha256) ||
    !Number.isSafeInteger(file.sizeBytes) ||
    file.sizeBytes < 0 ||
    file.sizeBytes > 256 * 1024 * 1024
  ) {
    throw new Error("Invalid channel attachment");
  }
  return `channel/${file.sha256.toLowerCase()}-${file.sizeBytes}/${sanitizeChannelFilename(file.name)}`;
}

export async function cachedChannelFile(
  file: HermesChannelFile,
  disk = nativeDisk,
): Promise<LocalChannelFile | null> {
  const path = filePath(file);
  const cached = await disk.stat(path);
  return cached?.size === file.sizeBytes ? { path, uri: cached.uri } : null;
}

export async function streamChannelFile(
  client: ChannelFileClient,
  messageId: string,
  index: number,
  file: HermesChannelFile,
  progress: (bytes: number) => void,
  disk = nativeDisk,
): Promise<LocalChannelFile> {
  const path = filePath(file);
  const cached = await cachedChannelFile(file, disk);
  if (cached) return cached;
  // The dot prefix reserves a name that remote filenames cannot collide with.
  const part = path.replace(/\/([^/]+)$/, "/.$1.part");
  const partial = await disk.stat(part);
  let offset = partial?.size ?? 0;
  if (!partial || offset > file.sizeBytes) {
    await disk.create(part);
    offset = 0;
  }
  progress(offset);
  while (offset < file.sizeBytes) {
    const length = Math.min(CHANNEL_RANGE_BYTES, file.sizeBytes - offset);
    const range = await client.readChannelFile({
      messageId,
      index,
      offsetBytes: offset,
      lengthBytes: length,
    });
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
    progress(offset);
  }
  // Android reads the part with a small buffer; no bytes cross into the WebView.
  if ((await disk.hash(part)) !== file.sha256.toLowerCase()) {
    await disk.remove(part);
    throw new Error(
      "Attachment checksum did not match. Try downloading it again.",
    );
  }
  await disk.rename(part, path);
  const complete = await cachedChannelFile(file, disk);
  if (!complete) throw new Error("Could not save attachment");
  return complete;
}

const transfers = new Map<
  string,
  {
    done: Promise<LocalChannelFile>;
    listeners: Set<(bytes: number) => void>;
    bytes: number;
  }
>();

export async function downloadChannelFile(
  client: ChannelFileClient,
  messageId: string,
  index: number,
  file: HermesChannelFile,
  progress: (bytes: number) => void,
) {
  const key = filePath(file);
  let transfer = transfers.get(key);
  if (!transfer) {
    const listeners = new Set<(bytes: number) => void>();
    const current = {
      bytes: 0,
      listeners,
      done: streamChannelFile(client, messageId, index, file, (bytes) => {
        current.bytes = bytes;
        for (const listener of listeners) listener(bytes);
      }).finally(() => transfers.delete(key)),
    };
    transfer = current;
    transfers.set(key, transfer);
  }
  transfer.listeners.add(progress);
  progress(transfer.bytes);
  try {
    return await transfer.done;
  } finally {
    transfer.listeners.delete(progress);
  }
}
