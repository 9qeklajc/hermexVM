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

const FROM = { kind: "channel", messageId: "id", index: 0 } as const;
type Disk = NonNullable<Parameters<typeof streamChannelFile>[5]>;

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
    async fetch() {
      throw new Error("no direct path");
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
    directRoute: vi.fn<ChannelClient["directRoute"]>(() => undefined),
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
      streamChannelFile(connect(client), "ns", FROM, file, progress, disk),
    ).rejects.toThrow("socket drop");
    expect([...files.keys()][0]).toMatch(/\.part$/);
    expect(progress).toHaveBeenLastCalledWith(CHANNEL_RANGE_BYTES, "contextvm");
    client.readChannelFile.mockClear();
    const local = await streamChannelFile(
      connect(client),
      "ns",
      FROM,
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
        streamChannelFile(connect(client), "ns", FROM, file, vi.fn(), disk),
      ).rejects.toThrow("Invalid attachment range");
    }
    await expect(
      streamChannelFile(connect(client), "ns", FROM, file, vi.fn(), disk),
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
      FROM,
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
      FROM,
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
      FROM,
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

  describe("over the direct path", () => {
    const TICKET = {
      host: "fd00::1",
      port: 9000,
      ticket: "t",
      secret: "s",
      expiresInMs: 600_000,
    };
    const contents = Buffer.from(
      Array.from({ length: CHANNEL_RANGE_BYTES * 6 }, (_, i) => i % 251),
    );
    const file = attachment(contents);

    /** Both routes to one file; `fetch` is what the native code would do. */
    function setup(
      fetch: Disk["fetch"],
      ticket: typeof TICKET | null = TICKET,
    ) {
      const { disk, files } = memoryDisk();
      const client = relayFile(contents);
      let current = ticket;
      const route = {
        next: vi.fn(async () => current),
        worked: vi.fn(),
        failed: vi.fn(() => (current = null)),
      };
      client.directRoute.mockReturnValue(route as never);
      disk.fetch = vi.fn(fetch);
      const write = (path: string, data: Buffer) =>
        files.set(path, Buffer.concat([files.get(path)!, data]));
      const progress = vi.fn();
      const controller = new AbortController();
      const run = () =>
        streamChannelFile(
          connect(client, controller.signal),
          "ns",
          FROM,
          file,
          progress,
          disk,
        );
      return {
        ...{ disk, files, client, route, write, progress, run, controller },
      };
    }

    it("writes the whole file natively and asks ContextVM for no bytes", async () => {
      const test = setup(async (_ticket, { path, offset }) => {
        test.write(path, contents.subarray(offset));
      });
      const { path } = await test.run();
      expect(test.files.get(path)).toEqual(contents);
      expect(test.client.readChannelFile).not.toHaveBeenCalled();
      expect(test.client.directRoute).toHaveBeenCalledWith(FROM);
      expect(test.progress).toHaveBeenLastCalledWith(contents.length, "fips");
    });

    it("goes on over ContextVM from the bytes on disk when it breaks off", async () => {
      const cut = 2 * CHANNEL_RANGE_BYTES + 100;
      const test = setup(async (_ticket, { path }) => {
        test.write(path, contents.subarray(0, cut));
        throw new Error("reset");
      });
      const { path } = await test.run();
      expect(test.files.get(path)).toEqual(contents);
      expect(test.client.readChannelFile.mock.calls[0]![0]).toMatchObject({
        offsetBytes: cut,
      });
      expect(test.route.failed).toHaveBeenCalledOnce();
      expect(test.progress).toHaveBeenLastCalledWith(
        contents.length,
        "contextvm",
      );
    });

    it("takes over from ContextVM in the middle of a file", async () => {
      const test = setup(async (_ticket, { path, offset }) => {
        expect(offset).toBe(2 * CHANNEL_RANGE_BYTES);
        test.write(path, contents.subarray(offset));
      });
      test.route.next.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      const { path } = await test.run();
      expect(test.files.get(path)).toEqual(contents);
      expect(test.client.readChannelFile).toHaveBeenCalledTimes(2);
    });

    it("loads a file with a wrong checksum again over ContextVM, once", async () => {
      const test = setup(async (_ticket, { path }) => {
        test.write(path, Buffer.alloc(contents.length));
      });
      const { path } = await test.run();
      expect(test.files.get(path)).toEqual(contents);
      expect(test.disk.fetch).toHaveBeenCalledOnce();
      const broken = setup(async (_ticket, { path }) => {
        broken.write(path, Buffer.alloc(contents.length));
      });
      broken.client.readChannelFile.mockImplementation(
        relayFile(Buffer.alloc(contents.length)).readChannelFile,
      );
      await expect(broken.run()).rejects.toThrow("checksum");
      expect(broken.files.size).toBe(0);
    });

    it("stops both routes when the connection is replaced", async () => {
      const test = setup(async () => {
        test.controller.abort();
        throw new Error("cancelled");
      });
      await expect(test.run()).rejects.toThrow("replaced");
      expect(test.client.readChannelFile).not.toHaveBeenCalled();
    });

    it("refuses files over 256 MiB before anything is written", async () => {
      const test = setup(async () => {});
      const large = { ...file, sizeBytes: 256 * 1024 * 1024 + 1 };
      await expect(
        streamChannelFile(
          connect(test.client),
          "ns",
          FROM,
          large,
          vi.fn(),
          test.disk,
        ),
      ).rejects.toThrow("Invalid channel attachment");
      expect(test.files.size).toBe(0);
    });

    it("reads chat files with their own call", async () => {
      const { disk, files } = memoryDisk();
      const { readChannelFile: read } = relayFile(contents);
      const readFile = vi.fn(({ offsetBytes, lengthBytes }) =>
        read({ offsetBytes, lengthBytes }),
      );
      const client = { readFile, directRoute: () => undefined };
      const { path } = await streamChannelFile(
        connect(client as never),
        "ns",
        { kind: "file", id: "a.png" },
        file,
        vi.fn(),
        disk,
      );
      expect(files.get(path)).toEqual(contents);
      expect(readFile.mock.calls[0]![0]).toMatchObject({ id: "a.png" });
    });
  });
});
