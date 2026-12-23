// The bridge's context tools against a real tui_gateway; prints what each step returned.
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [dist, agentRoot, home, otherModel] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(join(dist, name)).href);
const { HermesGateway, hermesGatewayCommand } = await load("gateway.js");
const { registerHermesTools } = await load("tools.js");
const { HandoffStore } = await load("handoff-store.js");
const { ContextWindows, hermesContextWindow } = await load("context-window.js");

const log = (...parts) => process.stderr.write(`${parts.join(" ")}\n`);
console.log = log;
const gateway = new HermesGateway({
  command: hermesGatewayCommand(agentRoot, home),
});
const tools = new Map();
const resolve = hermesContextWindow(agentRoot);
registerHermesTools(
  { registerTool: (name, _config, handler) => tools.set(name, handler) },
  gateway,
  {
    hermesHome: home,
    handoffStore: new HandoffStore(mkdtempSync(join(home, "bridge-"))),
    contextWindows: new ContextWindows(resolve),
  },
  {},
  {},
);
const stream = {
  isActive: () => true,
  write: async () => {},
  close: async () => {},
};
const call = async (name, args) => {
  const result = await tools.get(name)(
    { agentId: "default", ...args },
    { _meta: { stream } },
  );
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return result.structuredContent;
};

const steps = {};
try {
  let chatId;
  const send = async (text) =>
    ({ chatId } = await call("hermes.chat.send", { chatId, text }));
  await send(`question 0 ${"detail ".repeat(400)}`);
  steps.short = await call("hermes.chat.compress", { chatId });
  for (let n = 1; n < 12; n++)
    await send(`question ${n} ${"detail ".repeat(400)}`);
  steps.answered = await call("hermes.chat.context", { chatId });
  steps.compress = await call("hermes.chat.compress", { chatId });
  steps.compressed = await call("hermes.chat.context", { chatId });
  steps.history = [];
  for (let beforeOrdinal; ;) {
    const page = await call("hermes.chats.history", { chatId, beforeOrdinal });
    steps.history.unshift(
      ...page.messages.map(({ text }) => text.slice(0, 11)),
    );
    beforeOrdinal = page.nextBeforeOrdinal;
    if (beforeOrdinal === undefined) break;
  }
  await send("one more question");
  steps.again = await call("hermes.chat.context", { chatId });
  // Hermes defers a switch until the turn before has fully ended.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await call("hermes.model.switch", {
    chatId,
    model: otherModel,
    provider: "custom:claude-bridge",
  });
  steps.switched = await call("hermes.chat.context", { chatId });
  const route = { home, provider: "custom:claude-bridge" };
  steps.windows = [
    await resolve({ ...route, model: "model-a" }),
    await resolve({ ...route, model: otherModel }),
    await resolve({ ...route, model: "model-unknown" }),
  ];
} finally {
  await gateway.stop();
}
process.stdout.write(JSON.stringify(steps));
