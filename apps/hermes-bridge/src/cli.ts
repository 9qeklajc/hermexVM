#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { bridgeDataRoot } from "./data-root.js";

const usage =
  "Usage: hermex send TEXT [--file FILE] [--from NAME] [--id KEY] | hermex listen [--after SEQ] [--store ID] | hermex status";

class UsageError extends Error {}

function parseCommand([command, ...args]: string[]) {
  try {
    if (command === "send") {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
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
        options: { after: { type: "string" }, store: { type: "string" } },
      });
      const after =
        values.after === undefined ? undefined : Number(values.after);
      if (
        after === undefined ||
        (/^\d+$/.test(values.after ?? "") && Number.isSafeInteger(after))
      ) {
        return { command, after, storeId: values.store } as const;
      }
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
          ...(args.sender ? { sender: args.sender } : {}),
          text:
            args.text === "-" ? await readStdin(CHANNEL_TEXT_BYTES) : args.text,
        },
        () => args.paths.map((path) => ({ path })),
      );
      await printJson({ id: message.id, seq: message.seq });
    } else if (args.command === "status") {
      await printJson({
        storeId: store.storeId,
        latestSeq: store.latestSeq(),
        clients: store.clients(),
      });
    } else {
      if (args.storeId !== undefined && args.storeId !== store.storeId)
        throw new Error(
          `Channel store mismatch: expected ${args.storeId}, found ${store.storeId}`,
        );
      let after = args.after ?? store.latestSeq();
      for (;;) {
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
