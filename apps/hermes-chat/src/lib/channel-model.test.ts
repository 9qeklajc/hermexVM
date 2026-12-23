import { describe, expect, it } from "vitest";
import type { HermesChannelMessage } from "@contexcgi/protocol";
import { matchesModelSearch } from "../components/ModelPicker";
import {
  blockedSwitch,
  messagePreview,
  modelCommand,
  modelLabel,
  parseModelCommand,
  readableText,
  recentSwitches,
} from "./channel-model";

const opus = "/model claude-opus-5-6 --provider custom:claude-bridge --session";
const thread = (...items: ["agent" | "client", string][]) =>
  items.map(([from, text], index): HermesChannelMessage => ({
    seq: index + 1,
    id: `m${index + 1}`,
    from,
    text,
    at: index,
    files: [],
  }));

describe("model command", () => {
  it.each([
    ["gpt-6.2-sol", "openai-codex"],
    ["thinkingmachines/inkling:free", "openrouter"],
    ["~anthropic/claude-opus-latest", "openrouter"],
    ["@deepseek-v4-pro", "custom:bitrouter-(localhost:4356)"],
    ["glm-5.3-flash", "custom"],
    ["claude-opus-5-6", "custom:claude-bridge"],
  ])("round-trips %s on %s with an explicit scope", (model, provider) => {
    for (const global of [false, true]) {
      const target = { model, provider, global };
      const command = modelCommand(target);
      expect(command).toBe(
        `/model ${model} --provider ${provider} ${global ? "--global" : "--session"}`,
      );
      expect(parseModelCommand(command)).toEqual(target);
    }
  });

  it.each([
    "",
    "reset",
    "two words",
    "a\n/stop",
    "a b",
    "--global",
    "x—global", // Hermes turns this dash into a flag
  ])("refuses the unsafe name %j", (name) => {
    expect(() =>
      modelCommand({ model: name, provider: "openrouter", global: false }),
    ).toThrow();
    if (name !== "reset")
      expect(() =>
        modelCommand({ model: "glm", provider: name, global: false }),
      ).toThrow();
  });

  it("recognises a typed switch and leaves other text alone", () => {
    expect(
      parseModelCommand("/model claude-opus-5-6 --provider claude-bridge"),
    ).toEqual({
      model: "claude-opus-5-6",
      provider: "claude-bridge",
      global: false,
    });
    for (const text of [
      "/model",
      "/model claude-opus-5-6",
      `${opus} --once`,
      `${opus}\nand more`,
      `see ${opus}`,
    ])
      expect(parseModelCommand(text)).toBeUndefined();
  });

  it.each([
    ["claude-opus-5-6", "Claude Opus 5.6"],
    ["anthropic/claude-opus-5.5", "Claude Opus 5.5"],
    ["claude-sonnet-4-5-20250929", "Claude Sonnet 4.5 20250929"],
    ["gpt-6.2-sol", "GPT 6.2 Sol"],
    ["qwen3.5:9b", "Qwen3.5:9b"],
  ])("labels %s as %s", (model, label) => {
    expect(modelLabel(model)).toBe(label);
  });

  it("lists distinct recent switches, newest first", () => {
    const messages = thread(
      ["client", "/model a --provider p"],
      ["client", opus],
      ["agent", "/model from-agent --provider p"],
      ["client", "/model a --provider p --global"],
    );
    expect(recentSwitches(messages).map((item) => item.model)).toEqual([
      "a",
      "claude-opus-5-6",
    ]);
  });
});

describe("blocked switch", () => {
  const agent = { model: "gpt-6.2-sol", provider: "openai-codex", busy: true };
  const refused = thread(["client", opus], ["agent", "Agent is running"]);

  it("offers to stop only while a running task prevented the latest switch", () => {
    expect(blockedSwitch({ agent, messages: refused, replies: [] })).toBe("m1");
    for (const state of [
      { agent: null, messages: refused },
      { agent: { busy: true }, messages: refused },
      { agent: { ...agent, busy: false }, messages: refused },
      {
        agent: {
          busy: true,
          model: "claude-opus-5-6",
          provider: "custom:claude-bridge",
        },
        messages: refused,
      },
      { agent, messages: thread(["client", opus]) },
      {
        agent,
        messages: thread(
          ["client", opus],
          ["agent", "Agent is running"],
          ["client", "never mind"],
        ),
      },
    ])
      expect(blockedSwitch({ ...state, replies: [] })).toBeUndefined();
    expect(
      blockedSwitch({
        agent,
        messages: refused,
        replies: [{ id: "r", text: "/stop", at: 1 }],
      }),
    ).toBeUndefined();
  });
});

it("finds models by words from the provider and id in any notation", () => {
  const find = (query: string) =>
    matchesModelSearch(query, "claude-bridge", "claude-opus-5-6");
  expect(find("opus 5.6")).toBe(true);
  expect(find("BRIDGE opus")).toBe(true);
  expect(find("opus-5.6")).toBe(true);
  expect(find("opus 5.5")).toBe(false);
});

it("previews a message as one line of plain text", () => {
  const preview = (change: Partial<HermesChannelMessage>) =>
    messagePreview({
      ...{ seq: 1, id: "1", from: "agent", text: "", files: [], at: 1 },
      ...change,
    });
  expect(preview({ text: "# Done\n\n- **3** [files](x) in `a_b`" })).toBe(
    "Done - 3 files in a_b",
  );
  expect(
    preview({
      from: "client",
      text: "/model claude-opus-5-6 --provider p --session",
    }),
  ).toBe("You: Switch to Claude Opus 5.6");
  expect(
    preview({ from: "client", text: "Replying to Agent:\n> long\n\nyes" }),
  ).toBe("You: yes");
  expect(preview({ from: "client", text: "/compress here 3" })).toBe(
    "You: Tidy up",
  );
  const file = { name: "a.pdf", mimeType: "", sizeBytes: 1, sha256: "" };
  expect(preview({ files: [file] })).toBe("a.pdf");
});

it("copies and quotes a message the way it is shown", () => {
  const sent = (text: string, files: string[] | number = []) =>
    readableText({ from: "client", text, files });
  expect(sent("**as** typed", ["a.pdf"])).toBe("**as** typed");
  expect(sent(opus)).toBe("Switch to Claude Opus 5.6 (claude-bridge)");
  expect(sent("/model glm-5 --provider z --global")).toBe(
    "Switch to GLM 5 (z, also for new conversations)",
  );
  expect(sent("/compress here 3")).toBe("Tidy up");
  expect(sent("/new")).toBe("Start fresh");
  expect(readableText({ from: "agent", text: opus, files: [] })).toBe(opus);
  expect(sent("", ["a.pdf", "b.png"])).toBe("a.pdf\nb.png");
  expect(sent("", 1)).toBe("1 attachment");
  expect(sent("", 2)).toBe("2 attachments");
});
