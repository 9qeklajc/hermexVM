import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FileTransferRegistry } from "@contexcgi/file-transfer";
import {
  HERMES_CHANNEL_ANSWER_TOOL_NAME,
  HERMES_CHANNEL_FILE_TOOL_NAME,
  HERMES_CHANNEL_SAVE_TOOL_NAME,
  HERMES_CHANNEL_SEND_TOOL_NAME,
  HERMES_CHANNEL_SYNC_TOOL_NAME,
  HERMES_MAIN_CHANNEL_ID,
} from "@contexcgi/protocol";
import { z } from "zod";
import { readChannelAgents } from "./channel-agent.js";
import type { ChannelStore } from "./channel-store.js";
import type { ContextWindows } from "./context-window.js";

export function requireClientPubkey(extra: {
  _meta?: Record<string, unknown>;
}): string {
  const key = extra._meta?.clientPubkey;
  if (typeof key !== "string" || !key)
    throw new Error("Client identity is required for the channel");
  return key;
}

function structured(data: Record<string, unknown>): CallToolResult {
  // Don't serialize the whole payload twice: sync's byte budget is for the wire.
  return { content: [], structuredContent: data };
}

export function registerChannelTools(
  server: McpServer,
  store: ChannelStore,
  registry?: FileTransferRegistry,
  hermesHome?: string,
  windows?: ContextWindows,
): void {
  server.registerTool(
    HERMES_CHANNEL_SYNC_TOOL_NAME,
    {
      description:
        "Read agent channel messages and changed channels after their cursors and register this client for doorbells.",
      inputSchema: {
        after: z.number().int().nonnegative(),
        limit: z.number().int().positive().default(50),
        channelsAfter: z.number().int().nonnegative().default(0),
        requestsAfter: z.number().int().nonnegative().optional(),
      },
    },
    async (args, extra) => {
      const page = await store.sync(
        requireClientPubkey(extra),
        args.after,
        args.limit,
        args.channelsAfter,
        args.requestsAfter,
      );
      // Read after the messages: a confirmation never arrives with old state.
      const agents = hermesHome ? readChannelAgents(hermesHome, windows) : {};
      const agent = agents[HERMES_MAIN_CHANNEL_ID];
      return structured({ ...page, agents, ...(agent ? { agent } : {}) });
    },
  );
  server.registerTool(
    HERMES_CHANNEL_SEND_TOOL_NAME,
    {
      description:
        "Send a client reply to the local agent channel; repeated ids return the original message.",
      inputSchema: {
        id: z.string().min(1),
        channel: z.string().optional(),
        text: z.string(),
        fileIds: z.array(z.string().min(1)).optional(),
      },
    },
    async ({ id, channel, text, fileIds }, extra) => {
      const pubkey = requireClientPubkey(extra);
      const message = await store.send(
        { id, channel, text, from: "client", clientPubkey: pubkey },
        async () => {
          const sources = [];
          for (const fileId of fileIds ?? []) {
            const file = await registry?.get(fileId);
            const path = file?.metadata?.absolutePath;
            if (
              !file ||
              typeof path !== "string" ||
              file.metadata?.uploadedBy !== pubkey
            ) {
              throw new Error(`Channel upload not found: ${fileId}`);
            }
            sources.push({
              path,
              name: file.filename,
              mimeType: file.mimeType,
            });
          }
          return sources;
        },
      );
      return structured({ message });
    },
  );
  server.registerTool(
    HERMES_CHANNEL_ANSWER_TOOL_NAME,
    {
      description:
        "Answer one open request by its id. Only the first answer to a request counts.",
      inputSchema: {
        id: z.string().min(1),
        choices: z.array(z.string()).max(50).optional(),
        text: z.string().optional(),
      },
    },
    async ({ id, choices, text }, extra) =>
      structured(
        await store.answerRequest(requireClientPubkey(extra), {
          id,
          choices,
          text,
        }),
      ),
  );
  server.registerTool(
    HERMES_CHANNEL_SAVE_TOOL_NAME,
    {
      description:
        "Create a channel if the id is new, else change its name, purpose or archived state.",
      inputSchema: {
        id: z.string(),
        name: z.string().optional(),
        purpose: z.string().optional(),
        archived: z.boolean().optional(),
      },
    },
    async (args, extra) => {
      requireClientPubkey(extra);
      return structured({ channel: await store.saveChannel(args) });
    },
  );
  server.registerTool(
    HERMES_CHANNEL_FILE_TOOL_NAME,
    {
      description: "Read up to 36 KiB of a channel attachment as base64.",
      inputSchema: {
        messageId: z.string().min(1),
        index: z.number().int().nonnegative(),
        offsetBytes: z.number().int().nonnegative(),
        lengthBytes: z.number().int().positive(),
      },
    },
    async (args, extra) => {
      requireClientPubkey(extra);
      return structured(
        await store.readFile(
          args.messageId,
          args.index,
          args.offsetBytes,
          args.lengthBytes,
        ),
      );
    },
  );
}
