// Questions of a real tui_gateway in an agent chat; prints what the app would see and what Hermes accepted.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, agentRoot, home] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(dist, name)).href);
const { HermesGateway, hermesGatewayCommand } = await load("gateway.js");
const { registerHermesTools } = await load("tools.js");
const { HandoffStore } = await load("handoff-store.js");
const { ContextWindows, hermesContextWindow } = await load("context-window.js");

console.log = (...parts) => process.stderr.write(`${parts.join(" ")}\n`);
const gateway = new HermesGateway({
  command: hermesGatewayCommand(agentRoot, home),
});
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
const events = [];
const stream = {
  isActive: () => true,
  write: async (chunk) => {
    for (const line of chunk.split("\n"))
      if (line) events.push(JSON.parse(line));
  },
  close: async () => {},
};
const call = (name, args) =>
  tools.get(name)({ agentId: "default", ...args }, { _meta: { stream } });
const event = async (type, count) => {
  const until = Date.now() + 60_000;
  while (true) {
    const found = events.filter((item) => item.type === type);
    if (found.length >= count) return found;
    if (Date.now() > until) throw new Error(`No ${type}: ${events.length}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

try {
  const turn = call("hermes.chat.send", { text: "ASK me" });
  const { chatId } = (await event("chat.started", 1))[0];
  const [first, second] = await event("clarify.request", 2);
  const answer = async ({ requestId }, text) =>
    !(
      await call("hermes.chat.clarify.answer", {
        ...{ chatId, requestId, answer: text },
      })
    ).isError;
  const accepted = [
    await answer(first, "Berlin"),
    await answer(first, "Hamburg"), // Another device, too late.
    await answer(second, "Otter"),
    await answer(second, "Beaver"),
  ];
  const { structuredContent } = await turn;
  process.stdout.write(
    JSON.stringify({
      questions: [first, second],
      accepted,
      closed: events
        .map(({ closedRequest }) => closedRequest)
        .filter(Boolean)
        .map((id) => [first, second].findIndex((q) => q.requestId === id)),
      text: structuredContent.text,
    }),
  );
} finally {
  await gateway.stop();
}
