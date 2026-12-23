import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FileTransferRegistry } from "@contexcgi/file-transfer";
import {
  HERMES_CHANNEL_SEND_TOOL_NAME,
  type HermesChannelMessage,
} from "@contexcgi/protocol";
import { expect, it } from "vitest";
import { ChannelStore } from "./channel-store.js";
import { registerChannelTools } from "./channel-tools.js";

type Handler = (
  args: { id: string; text: string; fileIds?: string[] },
  extra: { _meta: { clientPubkey: string } },
) => Promise<{ structuredContent: { message: HermesChannelMessage } }>;

it("binds message ids and uploads of any extension to the authenticated client", async () => {
  const root = await mkdtemp(join(tmpdir(), "hermex-channel-tools-"));
  const store = new ChannelStore(root, "bridge");
  try {
    const registry = new FileTransferRegistry({ root: join(root, "uploads") });
    const handlers = new Map<string, Handler>();
    const server = {
      registerTool: (name: string, _config: unknown, handler: Handler) =>
        handlers.set(name, handler),
    } as unknown as McpServer;
    registerChannelTools(server, store, registry);
    const sendAs = (
      clientPubkey: string,
      args: { id: string; text: string; fileIds?: string[] },
    ) =>
      handlers.get(HERMES_CHANNEL_SEND_TOOL_NAME)!(args, {
        _meta: { clientPubkey },
      });

    const data = Buffer.from("phone data");
    const { uploadId } = await registry.initUpload(
      {
        filename: "artifact.odd_extension",
        sizeBytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
      },
      "phone-a",
    );
    await registry.uploadChunk(
      {
        uploadId,
        index: 0,
        totalChunks: 1,
        contentBase64: data.toString("base64"),
      },
      "phone-a",
    );
    const { id: fileId } = await registry.finalizeUpload(uploadId, "phone-a");

    const message = { id: "reply", text: "hi", fileIds: [fileId] };
    await expect(sendAs("phone-b", message)).rejects.toThrow(
      "Channel upload not found",
    );
    const sent = await sendAs("phone-a", message);
    expect(sent.structuredContent.message.files).toMatchObject([
      { name: "artifact.odd_extension", sizeBytes: data.length },
    ]);
    expect(await sendAs("phone-a", message)).toEqual(sent);
    await expect(sendAs("phone-b", message)).rejects.toThrow(
      "different sender",
    );
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
