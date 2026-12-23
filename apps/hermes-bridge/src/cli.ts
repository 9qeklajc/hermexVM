#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { hermesChannelId } from "@contexcgi/protocol";
import { z } from "zod";
import { bridgeDataRoot } from "./data-root.js";

const usage =
  "Usage: hermex send TEXT [--channel ID] [--file FILE] [--from NAME] [--id KEY] | hermex listen [--after SEQ] [--store ID] [--requests OWNER] | hermex request open --id KEY [--channel ID] [--from NAME] < JSON | hermex request settle < JSON | hermex status | hermex channel create NAME --purpose TEXT [--id ID] | hermex channel list | hermex channel archive ID";

class UsageError extends Error {}

function parseCommand([command, ...args]: string[]) {
  try {
    if (command === "send") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          channel: { type: "string" },
          file: { type: "string", multiple: true },
          from: { type: "string" },
          id: { type: "string" },
        },
      });
      if (
        positionals.length === 1 &&
        values.id !== "" &&
        !values.file?.includes("")
      ) {
        return {
          command,
          channel: values.channel,
          text: positionals[0]!,
          paths: values.file ?? [],
          sender: values.from,
          id: values.id,
        } as const;
      }
    }
    if (command === "listen") {
      const { values } = parseArgs({
        args,
        options: {
          after: { type: "string" },
          store: { type: "string" },
          requests: { type: "string" },
        },
      });
      const after =
        values.after === undefined ? undefined : Number(values.after);
      if (
        after === undefined ||
        (/^\d+$/.test(values.after ?? "") && Number.isSafeInteger(after))
      ) {
        return {
          command,
          after,
          storeId: values.store,
          owner: values.requests,
        } as const;
      }
    }
    if (command === "request") {
      const [action, ...rest] = args;
      if (action === "open") {
        const { values } = parseArgs({
          args: rest,
          options: {
            channel: { type: "string" },
            from: { type: "string" },
            id: { type: "string" },
          },
        });
        if (values.id)
          return {
            command: "request open",
            id: values.id,
            channel: values.channel,
            sender: values.from,
          } as const;
      }
      if (action === "settle" && !rest.length)
        return { command: "request settle" } as const;
    }
    if (command === "channel") {
      const [action, ...rest] = args;
      if (action === "create") {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: { purpose: { type: "string" }, id: { type: "string" } },
        });
        const [name, ...extra] = positionals;
        if (name && !extra.length && values.purpose !== undefined)
          return {
            command: "channel create",
            name,
            purpose: values.purpose,
            id: values.id,
          } as const;
      }
      if (action === "list" && !rest.length)
        return { command: "channel list" } as const;
      if (
        action === "archive" &&
        rest.length === 1 &&
        !rest[0]!.startsWith("-")
      )
        return { command: "channel archive", id: rest[0]! } as const;
    }
    if (command === "status" && args.length === 0) return { command } as const;
  } catch {
    throw new UsageError(usage);
  }
  throw new UsageError(usage);
}

async function readStdin(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error("Channel text exceeds 256 KiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const requestOpen = z.object({
  text: z.string().min(1),
  request: z.strictObject({
    id: z.string().min(1).max(128),
    owner: z.string().min(1).max(128),
    kind: z.enum(["approval", "confirm", "clarify"]),
    title: z.string().optional(),
    body: z.string().min(1),
    description: z.string().optional(),
    choices: z
      .array(z.strictObject({ id: z.string().min(1), label: z.string() }))
      .max(50),
    multiple: z.boolean().optional(),
    freeText: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
});
const requestSettle = z.object({
  id: z.string().min(1),
  state: z.enum(["answered", "expired", "closed"]),
  answer: z
    .strictObject({
      choices: z.array(z.string()).optional(),
      text: z.string().optional(),
    })
    .optional(),
});

async function printJson(value: unknown): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`))
    await once(process.stdout, "drain");
}

async function main(): Promise<void> {
  const args = parseCommand(process.argv.slice(2));
  const { CHANNEL_TEXT_BYTES, ChannelStore } =
    await import("./channel-store.js");
  const store = new ChannelStore(bridgeDataRoot());
  try {
    if (args.command === "send") {
      const id = args.id ?? randomUUID();
      const message = await store.send(
        {
          id,
          from: "agent",
          channel: args.channel,
          ...(args.sender ? { sender: args.sender } : {}),
          text:
            args.text === "-" ? await readStdin(CHANNEL_TEXT_BYTES) : args.text,
        },
        () => args.paths.map((path) => ({ path })),
      );
      await printJson({ id: message.id, seq: message.seq });
    } else if (args.command === "request open") {
      // On stdin: a command may be long, and arguments show in process lists.
      const { text, request } = requestOpen.parse(
        JSON.parse(await readStdin(CHANNEL_TEXT_BYTES)),
      );
      const message = await store.send({
        id: args.id,
        from: "agent",
        channel: args.channel,
        ...(args.sender ? { sender: args.sender } : {}),
        text,
        request,
      });
      await printJson({ id: message.id, seq: message.seq });
    } else if (args.command === "request settle") {
      const { id, state, answer } = requestSettle.parse(
        JSON.parse(await readStdin(CHANNEL_TEXT_BYTES)),
      );
      await printJson({
        settled: await store.settleRequest(id, state, answer),
      });
    } else if (args.command === "channel create") {
      const id = args.id ?? hermesChannelId(args.name);
      if (!id)
        throw new Error("No channel id can be made from this name; add --id");
      await printJson(
        await store.createChannel({
          id,
          name: args.name,
          purpose: args.purpose,
        }),
      );
    } else if (args.command === "channel list") {
      for (const channel of store.channels()) await printJson(channel);
    } else if (args.command === "channel archive") {
      if (!store.channels().some(({ id }) => id === args.id))
        throw new Error(`Unknown channel: ${args.id}`);
      await printJson(await store.saveChannel({ id: args.id, archived: true }));
    } else if (args.command === "status") {
      await printJson({
        storeId: store.storeId,
        latestSeq: store.latestSeq(),
        clients: store.clients(),
        requests: true, // Tells the plugin that `request` and `--requests` exist.
      });
    } else {
      if (args.storeId !== undefined && args.storeId !== store.storeId)
        throw new Error(
          `Channel store mismatch: expected ${args.storeId}, found ${store.storeId}`,
        );
      let after = args.after ?? store.latestSeq();
      const { owner } = args;
      const passedOn = new Set<string>();
      if (owner) await store.closeForeignRequests(owner);
      for (;;) {
        for (const answer of owner ? store.answers(owner) : []) {
          if (passedOn.has(answer.request)) continue;
          await printJson(answer);
          passedOn.add(answer.request);
        }
        const messages = store.replies(after);
        for (const message of messages) {
          await printJson(message);
          after = message.seq;
        }
        if (messages.length < 50) await sleep(250);
      }
    }
  } finally {
    await store.close();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.replace(/[\r\n]+/g, " "));
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
