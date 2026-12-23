import type { HermesChannelMessage } from "@contexcgi/protocol";
import { describe, expect, it } from "vitest";
import { messagePreview } from "./channel-model";
import {
  blockedTidy,
  contextCommand,
  contextLevel,
  contextPercent,
  formatTokens,
  freshStarts,
  takeContextHint,
  thresholdPercent,
  TIDY_COMMAND,
  tidyOutcome,
  tidyOutcomes,
} from "./context-care";

const thread = (...items: ["agent" | "client", string][]) =>
  items.map(([from, text], index): HermesChannelMessage => ({
    seq: index + 1,
    id: `m${index + 1}`,
    from,
    text,
    at: index,
    files: [],
  }));

describe("fill level", () => {
  const opus = { size: 1_000_000, compressAt: 500_000 };

  it("is measured by Hermes' own threshold, not by the window", () => {
    expect(contextLevel({ ...opus, used: 178_235 })).toBe("calm");
    expect(contextLevel({ ...opus, used: 439_999 })).toBe("calm");
    expect(contextLevel({ ...opus, used: 440_000 })).toBe("near");
    expect(contextLevel({ ...opus, used: 500_000 })).toBe("full");
    const small = { size: 200_000, compressAt: 150_000 };
    expect(contextLevel({ ...small, used: 120_000 })).toBe("calm");
    expect(contextLevel({ ...small, used: 140_000 })).toBe("near");
    expect(thresholdPercent(small)).toBe(75);
    // Compression switched off, or an unknown threshold: no invented alarm.
    expect(contextLevel({ size: 200_000, used: 199_000 })).toBe("calm");
  });

  it.each([{}, opus, { ...opus, used: 0 }, { used: 5_000 }])(
    "has no percentage for %j",
    (context) => {
      expect(contextLevel(context)).toBe("unknown");
      expect(contextPercent(context)).toBeUndefined();
    },
  );

  it("rounds for people", () => {
    expect(contextPercent({ ...opus, used: 178_235 })).toBe(18);
    expect(contextPercent({ ...opus, used: 300 })).toBe(1);
    expect(contextPercent({ size: 100, used: 120 })).toBe(100);
    expect([950, 178_235, 999_600, 1_050_000].map(formatTokens)).toEqual([
      "950",
      "178k",
      "1M",
      "1.05M",
    ]);
  });
});

it("recognises its own commands and leaves other text alone", () => {
  expect(TIDY_COMMAND).toBe("/compress here 3");
  for (const text of [TIDY_COMMAND, "/compress", "/compress here"])
    expect(contextCommand(text)).toBe("tidy");
  for (const text of ["/new", "/reset", "/new garden plans"])
    expect(contextCommand(text)).toBe("fresh");
  for (const text of [
    "/compress the budget",
    "/compress --preview",
    "/news",
    "/new\nand more",
    "use /new",
    "/context",
  ])
    expect(contextCommand(text)).toBeUndefined();
  const preview = (text: string) =>
    messagePreview(thread(["client", text])[0]!);
  expect(preview(TIDY_COMMAND)).toBe("You: Tidy up");
  expect(preview("/new")).toBe("You: Start fresh");
});

describe("fresh start", () => {
  const done = "✨ Session reset! Starting fresh.\n\nModel: x";

  it("is where Hermes confirmed it, whatever was said in between", () => {
    const messages = thread(
      ["agent", "✨ Shiny idea"],
      ["client", "/new"],
      ["agent", "last words of the stopped task"],
      ["agent", done],
      ["client", "hello"],
      ["agent", "✨ Another one"],
      ["client", "/new"],
      ["client", "/new"],
      ["agent", "✨ Sitzung zurückgesetzt!"],
    );
    expect([...freshStarts(messages)]).toEqual(["m4", "m9"]);
    // The same after a reload or on another device: only messages are needed.
    expect(freshStarts(structuredClone(messages))).toEqual(
      freshStarts(messages),
    );
  });

  it("is not where Hermes asks back or refuses", () => {
    const question = "⚠️ /new: reply /approve, /always or /cancel";
    const asked = thread(["client", "/new"], ["agent", question]);
    expect(freshStarts(asked).size).toBe(0);
    expect(
      freshStarts(
        thread(
          ["client", "/new"],
          ["agent", question],
          ["client", "/approve"],
          ["agent", done],
        ),
      ),
    ).toEqual(new Set(["m4"]));
    expect(
      freshStarts(thread(["client", "/new"], ["agent", "⏳ Draining"])).size,
    ).toBe(0);
  });
});

describe("tidying up", () => {
  const refusal =
    "⏳ Agent is running — `/compress` can't run mid-turn. Wait for the current response or `/stop` first.";

  it.each([
    ["🗜️ Compressed: 24 → 18 messages\nApprox", "Tidied up."],
    ["Compressed: 24 → 18 messages", "Tidied up."],
    ["🗜️ Compressed with fallback: 9 → 4 messages", /without a summary/],
    ["Not enough conversation to compress (need at least 4)", /nothing/],
    ["Nothing to compress yet (all protected)", /nothing/],
    ["🗜️ No changes from compression: 2 messages", /nothing/],
    ["🗜️ Compression aborted: 9 messages preserved", /unchanged/],
    ["🗜️ Compression refused (summary would grow)", /unchanged/],
    ["⏳ Compression already in progress for this session", /already/],
    ["session busy — a /compress is running; run", /already/],
    [refusal, /still working/],
    ["session busy — Hermes is still replying.", /still working/],
    ["Compression failed: 401", "Tidying up did not work."],
    ["unknown method: session.compress", /This Hermes can't/],
  ])("puts %j in plain words", (answer, words) => {
    expect(tidyOutcome(answer)).toMatch(words);
  });

  it("explains only the answers to a tidy command", () => {
    const compressed = "🗜️ Compressed: 24 → 18 messages";
    expect([
      ...tidyOutcomes(
        thread(
          ["agent", compressed],
          ["client", TIDY_COMMAND],
          ["agent", "last words of the task"],
          ["agent", compressed],
          ["agent", compressed],
          ["client", "thanks"],
          ["agent", compressed],
        ),
      ).keys(),
    ]).toEqual(["m4"]);
    expect(tidyOutcome("Komprimierung fertig")).toBeUndefined();
  });

  it("offers to stop only while the running task prevented it", () => {
    const messages = thread(["client", TIDY_COMMAND], ["agent", refusal]);
    const agent = { busy: true };
    const state = { agent, messages, replies: [] };
    expect(blockedTidy(state)).toBe("m1");
    for (const change of [
      { agent: null },
      { agent: { busy: false } },
      { messages: messages.slice(0, 1) },
      { messages: thread(["client", TIDY_COMMAND], ["agent", "ok"]) },
      { messages: [...messages, ...thread(["client", "never mind"])] },
      { replies: [{ id: "r", text: "/stop", at: 1 }] },
    ])
      expect(blockedTidy({ ...state, ...change })).toBeUndefined();
  });
});

it("hints once per filling-up", () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  const at = (used?: number, estimated?: boolean) =>
    takeContextHint(
      "c",
      { used, estimated, size: 1_000_000, compressAt: 500_000 },
      storage,
    );
  expect(at(400_000)).toBe(false);
  expect(at(480_000, true)).toBe(false);
  expect(at(480_000)).toBe(true);
  expect(at(490_000)).toBe(false);
  expect(at(undefined)).toBe(false); // Right after tidying up.
  expect(at(510_000)).toBe(false);
  expect(at(60_000)).toBe(false);
  expect(at(480_000)).toBe(true);
});
