import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, getPublicKey, nip44 } from "nostr-tools";
import type { NostrEvent } from "nostr-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { HERMES_CHANNEL_ANSWER_TOOL_NAME } from "@contexcgi/protocol";
import { ActivityTracker } from "./activity.js";
import { ChannelDoorbell } from "./channel-doorbell.js";
import { ChannelStore, type ChannelRequestInsert } from "./channel-store.js";
import { registerChannelTools } from "./channel-tools.js";

let root: string;
let store: ChannelStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "hermex-request-"));
  store = new ChannelStore(root, "bridge");
});
afterEach(async () => {
  vi.useRealTimers();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

const choices = ["once", "always", "deny"].map((id) => ({ id, label: id }));
const ask = (id: string, change: Partial<ChannelRequestInsert> = {}) =>
  store.send({
    id: `message-${id}`,
    from: "agent",
    text: `rm ${id}: reply /approve`,
    request: {
      ...{ id, owner: "gateway", kind: "approval", body: `rm ${id}`, choices },
      ...change,
    },
  });
const requests = async (after = 0) =>
  (await store.sync("phone", 0, 50, 0, after)).requests ?? [];

it("answers exactly one request, once, and only the gateway confirms it", async () => {
  await ask("a");
  await ask("b");
  const first = await store.answerRequest("phone", {
    ...{ id: "b", choices: ["once"] },
  });
  expect(first).toMatchObject({
    accepted: true,
    request: { id: "b", state: "answering" },
  });
  expect(store.request("a")?.state).toBe("open");
  for (const choice of ["once", "always", "deny"])
    expect(
      await store.answerRequest("tablet", { id: "b", choices: [choice] }),
    ).toMatchObject({
      accepted: false,
      request: { answer: { choices: ["once"] } },
    });
  expect(store.answers("gateway")).toEqual([
    { request: "b", choices: ["once"] },
  ]);
  expect(store.answers("another gateway")).toEqual([]);
  expect(
    await store.settleRequest("b", "answered", { choices: ["once"] }),
  ).toBe(true);
  expect(await store.settleRequest("b", "expired")).toBe(false);
  expect(store.answers("gateway")).toEqual([]);
  expect(store.request("b")?.state).toBe("answered");
});

it("refuses what the request does not offer", async () => {
  await ask("a");
  await ask("q", { kind: "clarify", choices: [], freeText: true });
  for (const [id, answer] of [
    ["a", { choices: ["session"] }],
    ["a", { choices: ["once", "deny"] }],
    ["a", { choices: [] }],
    ["a", { text: "yes" }],
    ["q", { text: " " }],
    ["unknown", { choices: ["once"] }],
  ] as const)
    await expect(
      store.answerRequest("phone", {
        id,
        ...("text" in answer
          ? { text: answer.text }
          : { choices: [...answer.choices] }),
      }),
    ).rejects.toThrow();
  expect(store.answers("gateway")).toEqual([]);
  await expect(
    store.send({
      ...{ id: "forged", from: "client", clientPubkey: "phone", text: "x" },
      request: {
        ...{ id: "f", owner: "phone", kind: "approval", body: "x", choices },
      },
    }),
  ).rejects.toThrow("Only an agent");
});

it("takes no answer after the time limit", async () => {
  await ask("a", { timeoutMs: 1_000 });
  vi.useFakeTimers({ now: Date.now() + 1_001 });
  expect(
    (await store.answerRequest("phone", { id: "a", choices: ["once"] }))
      .accepted,
  ).toBe(false);
});

it("keeps requests over a bridge restart and closes those of an earlier gateway", async () => {
  await ask("a");
  await ask("b");
  await store.answerRequest("phone", { id: "b", choices: ["once"] });
  await store.close();
  store = new ChannelStore(root, "bridge");
  expect((await requests()).map(({ state }) => state)).toEqual([
    "open",
    "answering",
  ]);
  expect(await store.closeForeignRequests("gateway")).toBe(0);
  await ask("c", { owner: "next gateway" });
  expect(await store.closeForeignRequests("next gateway")).toBe(2);
  expect(["a", "b", "c"].map((id) => store.request(id)?.state)).toEqual([
    "closed",
    "closed",
    "open",
  ]);
});

it("syncs changes by their own cursor, and only to an app that asks for them", async () => {
  for (let index = 0; index < 12; index++) await ask(String(index));
  const old = await store.sync("phone", 0, 50, 0);
  expect(Object.keys(old)).not.toContain("requests");
  expect(Object.keys(old)).not.toContain("requestsSeq");
  expect(old.messages[0]?.text).toContain("/approve");
  const page = await store.sync("phone", 12, 50, 1, 0);
  expect(page.requests).toHaveLength(10);
  expect(page.now).toBeTypeOf("number");
  const rest = await store.sync("phone", 12, 50, 1, page.requestsSeq);
  expect(rest.requests?.map(({ id }) => id)).toEqual(["10", "11"]);
  await store.settleRequest("3", "expired");
  expect(await requests(rest.requestsSeq)).toMatchObject([
    { id: "3", messageId: "message-3", channel: "phone", state: "expired" },
  ]);
  const { requestsSeq } = await store.sync("phone", 12, 50, 1, 13);
  expect(requestsSeq).toBe(13);
});

it("needs a client identity and an unarchived channel to answer", async () => {
  await store.createChannel({ id: "garden", name: "Garden", purpose: "" });
  await store.send({
    ...{ id: "m", from: "agent", channel: "garden", text: "x" },
    request: {
      ...{ id: "g", owner: "gateway", kind: "approval", body: "x", choices },
    },
  });
  type Handler = (args: object, extra: object) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  registerChannelTools(
    {
      registerTool: (name: string, _: unknown, handler: Handler) =>
        handlers.set(name, handler),
    } as unknown as McpServer,
    store,
  );
  const answer = handlers.get(HERMES_CHANNEL_ANSWER_TOOL_NAME)!;
  const args = { id: "g", choices: ["once"] };
  await expect(answer(args, {})).rejects.toThrow("Client identity");
  await store.saveChannel({ id: "garden", archived: true });
  await expect(
    answer(args, { _meta: { clientPubkey: "phone" } }),
  ).rejects.toThrow("archived");
  await store.saveChannel({ id: "garden", archived: false });
  expect(
    await answer(args, { _meta: { clientPubkey: "phone" } }),
  ).toMatchObject({ structuredContent: { accepted: true } });
});

it("announces changes and rings without the command", async () => {
  const phoneKey = generateSecretKey();
  const phone = getPublicKey(phoneKey);
  const senderKey = generateSecretKey();
  const activity = new ActivityTracker();
  const seen = vi.fn();
  activity.subscribe(seen);
  await store.sync(phone, 0, 50);
  vi.useFakeTimers();
  const publish = vi.fn<(event: NostrEvent) => Promise<void>>(async () => {});
  const doorbell = new ChannelDoorbell(
    ...([store, activity, senderKey, new Set([phone]), publish] as const),
  );
  try {
    await ask("secret-command");
    await vi.advanceTimersByTimeAsync(1_000);
    const { content, pubkey } = publish.mock.calls[0]![0];
    const key = nip44.v2.utils.getConversationKey(phoneKey, pubkey);
    const body = nip44.v2.decrypt(content, key);
    expect(body).not.toContain("secret-command");
    expect(JSON.parse(body)).toMatchObject({
      body: "Hermes needs your answer. Open the app to see it.",
    });
    seen.mockClear();
    await store.settleRequest("secret-command", "expired");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(seen.mock.calls).toEqual([[{ type: "channel.updated", seq: 1 }]]);
    expect(publish).toHaveBeenCalledOnce();
  } finally {
    doorbell.close();
  }
});
