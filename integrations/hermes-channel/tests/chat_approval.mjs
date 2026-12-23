// Command approvals of a real tui_gateway in agent chats; prints what the app would see and which commands ran.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, agentRoot, home, box, mark] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(dist, name)).href);
const { HermesGateway, hermesGatewayCommand } = await load("gateway.js");
const { registerHermesTools } = await load("tools.js");
const { HandoffStore } = await load("handoff-store.js");
const { ContextWindows, hermesContextWindow } = await load("context-window.js");

console.log = (...parts) => process.stderr.write(`${parts.join(" ")}\n`);
const gateway = new HermesGateway({
  command: hermesGatewayCommand(agentRoot, home),
});
// Hermes asks for several commands at once only in sessions of its desktop app;
// in others it does so for parallel subagents, which this test does not need.
const request = gateway.request.bind(gateway);
gateway.request = (method, params, options) =>
  request(
    method,
    method === "session.create" ? { ...params, source: "desktop" } : params,
    options,
  );
const tools = new Map();
registerHermesTools(
  { registerTool: (name, _config, handler) => tools.set(name, handler) },
  gateway,
  {
    hermesHome: home,
    handoffStore: new HandoffStore(mkdtempSync(join(home, "bridge-"))),
    contextWindows: new ContextWindows(hermesContextWindow(agentRoot)),
  },
  {},
  {},
);
const until = async (what, find) => {
  const end = Date.now() + 60_000;
  while (true) {
    const found = find();
    if (found) return found;
    if (Date.now() > end) throw new Error(`Waited in vain: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};
const sids = new Map();
gateway.onEvent(({ type, session_id, payload }) => {
  if (type === "approval.request") sids.set(payload.request_id, session_id);
});
const open = (name, args) => {
  const events = [];
  const stream = {
    isActive: true,
    write: async (chunk) => {
      for (const line of chunk.split("\n"))
        if (line) events.push(JSON.parse(line));
    },
    close: async () => {},
  };
  const done = tools.get(name)(
    { agentId: "default", ...args },
    { _meta: { stream } },
  );
  const of = (type) => events.filter((event) => event.type === type);
  return { events, done, asked: () => of("approval.request") };
};
const call = async (name, args) =>
  !(await tools.get(name)({ agentId: "default", ...args }, {})).isError;
const tap = (chatId, { requestId }, choice) =>
  call("hermes.chat.approve", { chatId, requestId, choice });

const all = [];
/** A chat in which the agent wants to delete these folders. */
const deleting = async (...names) => {
  for (const name of names) mkdirSync(join(box, name));
  const commands = names.map((name) => `rm -rf ${join(box, name)}`);
  const chat = open("hermes.chat.send", {
    text: `RUN ${JSON.stringify(commands)}`,
  });
  all.push(chat);
  await until("approvals", () => chat.asked().length === names.length).catch(
    (cause) => {
      throw new Error(JSON.stringify(chat.events), { cause });
    },
  );
  const outcome = ({ requestId }) => {
    const id = requestId.split("/")[0];
    const closed = chat.events.filter(({ closedRequest }) =>
      closedRequest?.startsWith(id),
    );
    return closed.length
      ? (closed.map((event) => event.outcome).find(Boolean) ?? "closed")
      : "open";
  };
  const requests = names.map((name) =>
    chat.asked().find(({ command }) => command.endsWith(join(box, name))),
  );
  return { ...chat, chatId: chat.events[0].chatId, requests, outcome };
};
setTimeout(() => {
  console.log(JSON.stringify(all.map(({ events }) => events.slice(-6))));
  process.exit(1);
}, 150_000).unref();
const kept = (...names) => names.filter((name) => existsSync(join(box, name)));

try {
  const result = {};
  const one = await deleting("a", "b");
  const two = await deleting("c");
  const [a, b] = one.requests;
  const [c] = two.requests;
  result.card = a;

  // By voice: as a message, as the answer to a question, and past the bridge.
  const spoken = await deleting("voice");
  const [voice] = spoken.requests;
  const words = [
    "yes",
    "ja",
    "ok",
    "once",
    "always",
    "/approve",
    "/approve all",
  ];
  result.voice = [];
  for (const word of words)
    result.voice.push(
      await call("hermes.chat.send", {
        chatId: spoken.chatId,
        text: mark + word,
      }),
      await call("hermes.chat.clarify.answer", {
        ...{ chatId: spoken.chatId, requestId: voice.requestId, answer: word },
      }),
    );
  result.openAfterVoice = spoken.outcome(voice);
  for (const word of words)
    await gateway
      .request("prompt.submit", {
        ...{ session_id: sids.get(voice.requestId), text: mark + word },
      })
      .catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  result.pastBridge = spoken.outcome(voice);
  result.keptAfterVoice = kept("voice", "a", "b", "c");

  // Taps: another chat, the younger one first, twice, without an id.
  result.taps = [
    await tap(two.chatId, b, "once"),
    await tap(one.chatId, c, "once"),
    await tap(one.chatId, {}, "once"),
    await tap(one.chatId, b, "deny"),
    await tap(one.chatId, b, "always"),
  ];
  result.joined = open("hermes.chat.watch", { chatId: one.chatId });
  await until("the other device", () => result.joined.asked().length);
  result.joined = result.joined
    .asked()
    .map(({ command }) => command === a.command);
  result.keptWhileOpen = kept("a", "b", "c");
  result.taps.push(
    await tap(one.chatId, a, "once"),
    await tap(two.chatId, c, "once"),
  );
  await Promise.all([one.done, two.done]);
  result.outcomes = [one.outcome(a), one.outcome(b), two.outcome(c)];
  result.kept = kept("a", "b", "c");

  await call("hermes.chat.interrupt", { chatId: spoken.chatId });
  await spoken.done;
  const stopped = await deleting("stopped");
  await call("hermes.chat.interrupt", { chatId: stopped.chatId });
  await stopped.done;
  const config = join(home, "config.yaml");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace("timeout: 60", "timeout: 3"),
  );
  const late = await deleting("late");
  await late.done;
  result.late = [stopped, late].map((chat) => chat.outcome(chat.requests[0]));
  for (const { chatId, requests } of [stopped, late, one])
    result.late.push(await tap(chatId, requests[0], "once"));
  result.keptAtEnd = kept("b", "stopped", "late", "voice");
  process.stdout.write(JSON.stringify(result));
} finally {
  await gateway.stop();
}
