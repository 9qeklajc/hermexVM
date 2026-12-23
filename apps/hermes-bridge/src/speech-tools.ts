import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  HERMES_SPEECH_CANCEL_TOOL_NAME,
  HERMES_SPEECH_CAPABILITIES_TOOL_NAME,
  HERMES_SPEECH_SYNTHESIZE_TOOL_NAME,
} from "@contexcgi/protocol";
import { MAX_SPEECH_CHARS, type SpeechService } from "./speech.js";

/** The transport's allowlist decides who may call these, as for every tool. */
export function registerSpeechTools(
  server: McpServer,
  speech: Pick<SpeechService, "capabilities" | "synthesize">,
): void {
  const structured = (data: object, summary: string): CallToolResult => ({
    content: [{ type: "text", text: summary }],
    structuredContent: data as Record<string, unknown>,
  });
  const running = new Map<string, AbortController>();
  // Nobody can cancel the request of another client.
  const keyOf = (extra: { _meta?: Record<string, unknown> }, id: string) =>
    JSON.stringify([extra._meta?.clientPubkey ?? null, id]);
  server.registerTool(
    HERMES_SPEECH_CAPABILITIES_TOOL_NAME,
    {
      title: "Speech output capabilities",
      description:
        "Whether this bridge has its own voices for reading replies aloud, and which.",
      inputSchema: {},
    },
    async () => structured(await speech.capabilities(), "speech-capabilities"),
  );
  server.registerTool(
    HERMES_SPEECH_SYNTHESIZE_TOOL_NAME,
    {
      title: "Speak one sentence",
      description:
        "Turns one sentence into Ogg Opus audio with a voice of the self-hosted speech service.",
      inputSchema: {
        requestId: z.string().min(1).max(128),
        text: z.string().min(1).max(MAX_SPEECH_CHARS),
        lang: z.string().min(2).max(16),
        voice: z.string().min(1).max(64),
      },
    },
    async (args, extra) => {
      const key = keyOf(extra, args.requestId);
      const cancel = new AbortController();
      running.set(key, cancel);
      try {
        const result = await speech.synthesize(args, {
          signal: AbortSignal.any([cancel.signal, extra.signal]),
        });
        return structured(
          result,
          result.status === "ok" ? "speech" : result.message,
        );
      } finally {
        if (running.get(key) === cancel) running.delete(key);
      }
    },
  );
  server.registerTool(
    HERMES_SPEECH_CANCEL_TOOL_NAME,
    {
      title: "Cancel a sentence",
      description:
        "Stops the synthesis of a request. Always succeeds, even if the request is unknown or already finished.",
      inputSchema: { requestId: z.string().min(1).max(128) },
    },
    async ({ requestId }, extra) => {
      running.get(keyOf(extra, requestId))?.abort();
      return structured({ status: "ok" }, "cancelled");
    },
  );
}
