import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HermesChatEvent } from "@contexcgi/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HermesGateway } from "./gateway.js";
import { HandoffStore } from "./handoff-store.js";
import { registerHermesTools } from "./tools.js";

const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "../test-fixtures/fake-gateway.mjs",
);
type Result = { isError?: boolean; content: { text: string }[] };
type Handler = (args: object, extra: object) => Promise<Result>;
type Asked = HermesChatEvent & { type: "approval.request" };

let home: string;
let gateway: HermesGateway;
let sent: { method: string; params?: Record<string, unknown> }[];
let tools: Map<string, Handler>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "chat-approval-"));
  gateway = new HermesGateway({
    command: { command: process.execPath, args: [fixture] },
  });
  sent = [];
  const request = gateway.request.bind(gateway);
  gateway.request = (method, params, opts) => {
    sent.push({ method, params });
    return request(method, params, opts);
  };
  tools = new Map();
  const server = {
    registerTool: (name: string, _config: unknown, handler: Handler) =>
      tools.set(name, handler),
  };
  registerHermesTools(
    server as unknown as McpServer,
    gateway,
    {
      hermesHome: home,
      handoffStore: new HandoffStore(home),
    } as never,
    {} as never,
    {} as never,
  );
});
afterEach(async () => {
  await gateway.stop();
  rmSync(home, { recursive: true, force: true });
});

/** A device that sends a message or joins the turn. */
function open(name: "send" | "watch", args: object) {
  const events: HermesChatEvent[] = [];
  const stream = {
    isActive: true,
    write: async (chunk: string) => {
      for (const line of chunk.split("\n"))
        if (line) events.push(JSON.parse(line) as HermesChatEvent);
    },
    close: async () => {},
  };
  const done = tools.get(`hermes.chat.${name}`)!(
    { agentId: "default", ...args },
    { _meta: { stream } },
  );
  const asked = () =>
    events.filter((event): event is Asked => event.type === "approval.request");
  const closed = () =>
    events.flatMap((event) =>
      event.type === "status" && event.closedRequest
        ? [[event.closedRequest, event.outcome]]
        : [],
    );
  return { events, done, asked, closed };
}
async function run() {
  const phone = open("send", { text: "RUN" });
  await vi.waitFor(() => expect(phone.asked()).toHaveLength(2));
  const [started] = phone.events;
  const { chatId } = started as HermesChatEvent & { type: "chat.started" };
  const [first, second] = phone.asked();
  return { ...phone, chatId, first: first!, second: second! };
}
const answer = async (chatId: string, requestId?: string, choice = "once") => {
  const result = await tools.get("hermes.chat.approve")!(
    { agentId: "default", chatId, requestId, choice },
    {},
  );
  return result.isError ? result.content[0]!.text : "accepted";
};
const responses = () =>
  sent
    .filter(({ method }) => method === "approval.respond")
    .map(({ params }) => [params!.request_id, params!.choice]);
const CLOSED = "this request is no longer open";

it("shows the whole request, its choices and the time Hermes gives", async () => {
  const { first, second } = await run();
  expect(first).toMatchObject({
    ...{ command: "first", description: "recursive delete" },
    ...{ choices: ["once", "session", "always", "deny"], secondsLeft: 300 },
  });
  expect(second.choices).toEqual(["once", "deny"]);
});

it("answers the tapped one of two, once, and tells every device", async () => {
  const { chatId, first, second, closed, done } = await run();
  expect(
    await Promise.all([
      answer(chatId, second.requestId),
      answer(chatId, second.requestId, "deny"),
    ]),
  ).toEqual(["accepted", CLOSED]);
  expect(await answer(chatId, second.requestId)).toBe(CLOSED);
  expect(responses()).toEqual([[second.requestId!.split("/")[1], "once"]]);
  expect(closed()).toContainEqual([second.requestId, "once"]);

  // Another device joins: it gets the open one only, with the time that is left.
  const tablet = open("watch", { chatId });
  await vi.waitFor(() => expect(tablet.asked()).toHaveLength(1));
  expect(tablet.asked()[0]).toMatchObject({ requestId: first.requestId });
  expect(tablet.asked()[0]!.secondsLeft).toBeLessThanOrEqual(300);
  expect(await answer(chatId, first.requestId, "deny")).toBe("accepted");
  await Promise.all([done, tablet.done]);
  expect(tablet.closed()).toContainEqual([first.requestId, "deny"]);
  expect(tablet.events.at(-1)).toMatchObject({
    text: "second: once. first: deny.",
  });
});

it("never lets one chat answer for another", async () => {
  const [one, two] = [await run(), await run()];
  expect(await answer(one.chatId, two.first.requestId)).toBe(CLOSED);
  expect(await answer("unknown", two.first.requestId)).toBe(CLOSED);
  expect(responses()).toEqual([]);
  expect(await answer(two.chatId, two.first.requestId)).toBe("accepted");
  expect(one.closed()).toEqual([]);
});

it("refuses a choice Hermes does not offer", async () => {
  const { chatId, second } = await run();
  for (const choice of ["always", "session"])
    expect(await answer(chatId, second.requestId, choice)).toMatch(/not offer/);
  expect(responses()).toEqual([]);
  expect(await answer(chatId, second.requestId)).toBe("accepted");
});

it("approves nothing for an app that does not say which one", async () => {
  const { chatId, events } = await run();
  expect(await answer(chatId)).toMatch(/Update the app/);
  expect(responses()).toEqual([]);
  await vi.waitFor(() =>
    expect(events.at(-1)).toEqual({
      ...{ type: "status", text: "Update the app to answer this approval" },
    }),
  );
});

it("takes no answer after the time, a stop or a restart of Hermes", async () => {
  const late = await run();
  await gateway.request("prompt.submit", { session_id: "x", text: "EXPIRE" });
  await vi.waitFor(() =>
    expect(late.closed()).toEqual([
      [late.first.requestId!.split("/")[0], "expired"],
      [late.second.requestId!.split("/")[0], "expired"],
    ]),
  );
  expect(await answer(late.chatId, late.first.requestId)).toBe(CLOSED);

  const stopped = await run();
  await tools.get("hermes.chat.interrupt")!(
    { agentId: "default", chatId: stopped.chatId },
    {},
  );
  await stopped.done;
  expect(stopped.closed().map(([, outcome]) => outcome)).toEqual([
    undefined,
    undefined,
  ]);
  expect(await answer(stopped.chatId, stopped.first.requestId)).toBe(CLOSED);

  const dead = await run();
  gateway.publish({ type: "gateway.exited" });
  expect(await answer(dead.chatId, dead.first.requestId)).toBe(CLOSED);
  expect(responses()).toEqual([]);
});

it("can be tapped again if Hermes did not confirm the answer", async () => {
  const { chatId, first } = await run();
  const request = gateway.request;
  gateway.request = () => Promise.reject(new Error("timed out"));
  await expect(answer(chatId, first.requestId)).rejects.toThrow("timed out");
  gateway.request = request;
  expect(await answer(chatId, first.requestId)).toBe("accepted");
});
