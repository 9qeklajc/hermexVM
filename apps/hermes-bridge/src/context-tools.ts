import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  HERMES_CHAT_COMPRESS_TOOL_NAME,
  HERMES_CHAT_CONTEXT_TOOL_NAME,
  HERMES_COMPRESS_KEEP,
  type HermesChatCompressResult,
  type HermesChatContextResult,
  type HermesContextParts,
} from "@contexcgi/protocol";
import { z } from "zod";
import { readLastModel } from "./channel-agent.js";
import type { ContextWindows } from "./context-window.js";
import { GatewayRpcError, type HermesGateway } from "./gateway.js";
import { agentExists } from "./profiles.js";

/** tui_gateway's answer to `session.context_breakdown`. */
export type ContextBreakdown = {
  model?: string;
  context_max?: number;
  context_used?: number;
  context_source?: string;
  estimated_total?: number;
  categories?: { id?: string; tokens?: number }[];
};

const PARTS: Record<string, keyof HermesContextParts> = {
  conversation: "conversation",
  tool_definitions: "tools",
  mcp: "tools",
  subagent_definitions: "tools",
  system_prompt: "instructions",
  rules: "instructions",
  skills: "instructions",
  memory: "memory",
};

/** `lastModel` is the one that answered last; see readLastModel(). */
export function chatContext(
  data: ContextBreakdown,
  lastModel?: string,
): Omit<HermesChatContextResult, "busy"> {
  // Before Hermes has loaded the conversation there are only zeros.
  if (!data.categories?.length) return {};
  const parts = { conversation: 0, tools: 0, instructions: 0, memory: 0 };
  for (const { id, tokens } of data.categories) {
    const part = PARTS[id ?? ""];
    if (part) parts[part] += tokens ?? 0;
  }
  // After a model switch the last figure still belongs to the previous model.
  const measured =
    data.context_source !== "local_estimate" && lastModel === data.model;
  const used = measured ? data.context_used : data.estimated_total;
  return {
    ...(used ? { used, ...(measured ? {} : { estimated: true }) } : {}),
    ...(data.context_max ? { size: data.context_max } : {}),
    ...(data.model ? { model: data.model } : {}),
    parts,
  };
}

type CompressAnswer = {
  message?: string;
  summary?: {
    headline?: string;
    token_line?: string;
    note?: string | null;
  };
};

const BUSY = 4009;
const STOP_WAIT_MS = 30_000;
const SETTLE_MS = 3_000;

/** Context of the conversations in the bridge's own Hermes process. */
export function registerContextTools(
  server: McpServer,
  {
    gateway,
    hermesHome,
    windows,
    attach,
    isRunning,
  }: {
    gateway: HermesGateway;
    hermesHome: string;
    windows: ContextWindows;
    /** The live session of a chat, resumed if needed. */
    attach: (agentId: string, chatId: string) => Promise<{ sid: string }>;
    isRunning: (sid: string) => boolean;
  },
): void {
  const compressing = new Set<string>();
  const session = async (agentId: string, chatId: string) => {
    if (!agentExists(hermesHome, agentId))
      throw new Error(`unknown agent profile: ${agentId}`);
    return (await attach(agentId, chatId)).sid;
  };

  server.registerTool(
    HERMES_CHAT_CONTEXT_TOOL_NAME,
    {
      title: "Read how full a conversation's context is",
      description:
        "Returns the tokens in use, the context window, where Hermes compresses by itself, and an estimate of what takes up the space. Values Hermes does not know are missing.",
      inputSchema: { agentId: z.string().min(1), chatId: z.string().min(1) },
    },
    async ({ agentId, chatId }) => {
      const sid = await session(agentId, chatId);
      const data = await gateway.request<ContextBreakdown>(
        "session.context_breakdown",
        { session_id: sid },
      );
      const home =
        agentId === "default"
          ? hermesHome
          : join(hermesHome, "profiles", agentId);
      const last = lastModelOf(home, chatId);
      const context = chatContext(data, last?.model);
      const result: HermesChatContextResult = {
        ...context,
        ...(context.size && data.model && last?.model === data.model
          ? await windows.load({
              home,
              model: data.model,
              provider: last.provider,
              size: context.size,
            })
          : {}),
        busy: compressing.has(sid) || isRunning(sid),
      };
      return { content: [], structuredContent: result };
    },
  );

  server.registerTool(
    HERMES_CHAT_COMPRESS_TOOL_NAME,
    {
      title: "Summarise a conversation's older messages",
      description:
        "Runs Hermes' own manual compression, which keeps the most recent exchanges word for word. Hermes refuses while a turn is running, unless `stop` interrupts it first.",
      inputSchema: {
        agentId: z.string().min(1),
        chatId: z.string().min(1),
        stop: z.boolean().optional(),
      },
    },
    async ({ agentId, chatId, stop }) => {
      const sid = await session(agentId, chatId);
      const request = () =>
        gateway.request<CompressAnswer>(
          "session.compress",
          // Hermes parses this like the text after `/compress`.
          { session_id: sid, focus_topic: `here ${HERMES_COMPRESS_KEEP}` },
          { timeoutMs: 11 * 60_000 },
        );
      const run = async () => {
        // Hermes stays busy for a moment after the last word of an answer.
        const wait = stop ? STOP_WAIT_MS : isRunning(sid) ? 0 : SETTLE_MS;
        const deadline = Date.now() + wait;
        for (let stopped = false; ;) {
          try {
            return await request();
          } catch (error) {
            if (
              !(error instanceof GatewayRpcError) ||
              error.code !== BUSY ||
              Date.now() >= deadline
            )
              throw error;
            if (stop && !stopped)
              await gateway.request("session.interrupt", { session_id: sid });
            stopped = true;
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
        }
      };
      if (compressing.has(sid)) throw new Error("Compression already running");
      compressing.add(sid);
      try {
        const { summary, message } = await run();
        const result: HermesChatCompressResult = {
          message:
            message ??
            [summary?.headline, summary?.token_line, summary?.note]
              .filter(Boolean)
              .join("\n"),
        };
        return { content: [], structuredContent: result };
      } finally {
        compressing.delete(sid);
      }
    },
  );
}

function lastModelOf(home: string, sessionId: string) {
  try {
    const db = new DatabaseSync(join(home, "state.db"), { readOnly: true });
    try {
      return readLastModel(db, sessionId);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
