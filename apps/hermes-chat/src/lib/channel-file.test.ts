import { createHash } from "node:crypto";
import { Buffer } from "buffer";
import { describe, expect, it, vi } from "vitest";
import type { ChannelClient } from "./channel";
import {
  CHANNEL_RANGE_BYTES,
  downloadChannelFile,
  sanitizeChannelFilename,
  streamChannelFile,
} from "./channel-file";

type Disk = NonNullable<Parameters<typeof streamChannelFile>[6]>;

function memoryDisk() {
  const files = new Map<string, Buffer>();
  const disk: Disk = {
    async stat(path) {
      const file = files.get(path);
      return file ? { size: file.length, uri: `file://${path}` } : null;
    },
    async create(path) {
      files.set(path, Buffer.alloc(0));
    },
    async append(path, data) {
      files.set(
        path,
        Buffer.concat([files.get(path)!, Buffer.from(data, "base64")]),
      );
    },
    async remove(path) {
      files.delete(path);
    },
    async hash(path) {
      return sha(files.get(path)!);
    },
    async rename(from, to) {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };
  return { disk, files };
}

const sha = (source: Buffer) =>
  createHash("sha256").update(source).digest("hex");
const attachment = (source: Buffer) => ({
  name: "..\\path/file.bin",
  sizeBytes: source.length,
  mimeType: "application/octet-stream",
  sha256: sha(source),
});

function relayFile(contents: Buffer) {
  return {
    readChannelFile: vi.fn(
      async ({
        offsetBytes,
        lengthBytes,
      }: {
        offsetBytes: number;
        lengthBytes: number;
      }) => ({
        offsetBytes,
        sizeBytes: contents.length,
        contentBase64: contents
          .subarray(offsetBytes, offsetBytes + lengthBytes)
          .toString("base64"),
      }),
    ),
  };
}

const connect = (
  client: Pick<ChannelClient, "readChannelFile">,
  signal = new AbortController().signal,
) => ({ client: client as ChannelClient, signal });

describe("channel file streaming", () => {
  it("resumes from existing partial size, verifies SHA and renames only after completion", async () => {
    const contents = Buffer.alloc(CHANNEL_RANGE_BYTES * 2 + 5, 65);
    const file = attachment(contents);
    const { disk, files } = memoryDisk();
    const client = relayFile(contents);
    const next = client.readChannelFile.getMockImplementation()!;
    client.readChannelFile
      .mockImplementationOnce(next)
      .mockRejectedValueOnce(new Error("socket drop"));
    const progress = vi.fn();
    await expect(
      streamChannelFile(connect(client), "ns", "id", 0, file, progress, disk),
    ).rejects.toThrow("socket drop");
    expect([...files.keys()][0]).toMatch(/\.part$/);
    expect(progress).toHaveBeenLastCalledWith(CHANNEL_RANGE_BYTES);
    client.readChannelFile.mockClear();
    const local = await streamChannelFile(
      connect(client),
      "ns",
      "id",
      0,
      file,
      progress,
      disk,
    );
    expect(
      client.readChannelFile.mock.calls.map(([range]) => [
        range.offsetBytes,
        range.lengthBytes,
      ]),
    ).toEqual([
      [CHANNEL_RANGE_BYTES, CHANNEL_RANGE_BYTES],
      [2 * CHANNEL_RANGE_BYTES, 5],
    ]);
    expect(local.path).toMatch(/\/file\.bin$/);
    expect([...files.keys()]).toEqual([local.path]);
    expect(files.get(local.path)).toEqual(contents);
  });

  it("validates total size and never accepts an empty or corrupt range as success", async () => {
    const contents = Buffer.from("file");
    const file = attachment(contents);
    const { disk, files } = memoryDisk();
    const client = relayFile(Buffer.from("fail"));
    client.readChannelFile
      .mockResolvedValueOnce({
        offsetBytes: 0,
        sizeBytes: 3,
        contentBase64: "Zg==",
      })
      .mockResolvedValueOnce({
        offsetBytes: 0,
        sizeBytes: 4,
        contentBase64: "",
      });
    for (let i = 0; i < 2; i++) {
      await expect(
        streamChannelFile(connect(client), "ns", "id", 0, file, vi.fn(), disk),
      ).rejects.toThrow("Invalid attachment range");
    }
    await expect(
      streamChannelFile(connect(client), "ns", "id", 0, file, vi.fn(), disk),
    ).rejects.toThrow("checksum");
    expect(files.size).toBe(0);
  });

  it("finishes an empty file without a range request and sanitizes path components", async () => {
    const contents = Buffer.alloc(0);
    const file = attachment(contents);
    const client = relayFile(contents);
    const { disk, files } = memoryDisk();
    const local = await streamChannelFile(
      connect(client),
      "ns",
      "id",
      0,
      file,
      vi.fn(),
      disk,
    );
    expect(client.readChannelFile).not.toHaveBeenCalled();
    expect(files.get(local.path)?.length).toBe(0);
    expect(sanitizeChannelFilename("..\\../.secret\u0000.zip")).toBe(
      "secret_.zip",
    );
    expect(sanitizeChannelFilename("../..")).toBe("attachment");
  });

  it("stops on a replaced client and resumes the partial file on the current one", async () => {
    const contents = Buffer.alloc(CHANNEL_RANGE_BYTES * 2, 66);
    const file = attachment(contents);
    const { disk, files } = memoryDisk();
    const old = relayFile(contents);
    const next = old.readChannelFile.getMockImplementation()!;
    old.readChannelFile
      .mockImplementationOnce(next)
      .mockReturnValue(new Promise<never>(() => {}));
    const replaced = new AbortController();
    const first = downloadChannelFile(
      connect(old, replaced.signal),
      "ns",
      "id",
      0,
      file,
      vi.fn(),
      disk,
    );
    await vi.waitFor(() =>
      expect(old.readChannelFile).toHaveBeenCalledTimes(2),
    );
    const current = relayFile(contents);
    const second = downloadChannelFile(
      connect(current),
      "ns",
      "id",
      0,
      file,
      vi.fn(),
      disk,
    );
    replaced.abort();
    await expect(first).rejects.toThrow("replaced");
    const local = await second;
    expect(
      current.readChannelFile.mock.calls.map(([range]) => range.offsetBytes),
    ).toEqual([CHANNEL_RANGE_BYTES]);
    expect(old.readChannelFile).toHaveBeenCalledTimes(2);
    expect(local.path).toMatch(/^channel\/ns\//);
    expect(files.get(local.path)).toEqual(contents);
  });
});
