// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HermesChannelRequest,
  HermesChannelSyncResult,
} from "@contexcgi/protocol";
import { RequestCard } from "./components/RequestCard";
import {
  ChannelSync,
  EMPTY_CHANNEL,
  openChannelDatabase,
  type ChannelClient,
} from "./lib/channel";
import { typedAnswer } from "./lib/channel-request";
import { hasOpenRequest } from "./lib/talk-ask";
import { SPOKEN_MARK } from "./lib/talk";

const LABELS = ["once", "session", "always", "deny"];
const request = (
  change: Partial<HermesChannelRequest> = {},
): HermesChannelRequest => ({
  ...{ id: "r1", messageId: "m1", channel: "phone", kind: "approval" },
  ...{ body: "rm -rf build", description: "recursive delete" },
  choices: LABELS.map((id) => ({ id, label: `gateway ${id}` })),
  ...{ state: "open", openedAt: Date.now(), expiresAt: Date.now() + 60_000 },
  ...change,
});

let root: Root;
let box: HTMLElement;
const onAnswer = vi.fn<Parameters<typeof RequestCard>[0]["onAnswer"]>();
const show = (item: HermesChannelRequest, online = true) =>
  act(async () =>
    root.render(
      <RequestCard request={item} online={online} onAnswer={onAnswer} />,
    ),
  );
const buttons = () =>
  [...box.querySelectorAll("button")].map((b) => b.textContent);
const tap = (name: string) =>
  act(async () =>
    [...box.querySelectorAll("button")]
      .find((b) => b.textContent === name)!
      .click(),
  );

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  box = document.createElement("div");
  root = createRoot(box);
  onAnswer.mockReset().mockResolvedValue(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("card", () => {
  it("shows the whole request as plain text and only the offered choices", async () => {
    const body = "echo '**b** <img src=x onerror=alert(1)>' \u202egnp.exe";
    await show(request({ body }));
    expect(box.querySelector("code")?.textContent).toBe(
      body.replace("\u202e", "⟨U+202E⟩"),
    );
    expect(box.querySelector("img")).toBeNull();
    expect(box.textContent).toContain("recursive delete");
    expect(buttons()).toEqual([
      ...["Allow once", "Allow for this session", "Deny", "Always allow"],
    ]);
    expect(box.querySelector(".approval-always button")?.textContent).toBe(
      "Always allow",
    );
    await show(request({ choices: [{ id: "deny", label: "x" }] }));
    expect(buttons()).toEqual(["Deny"]);
  });

  it("speaks German on a German phone", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");
    await show(request());
    expect(buttons()).toContain("Einmal erlauben");
    await show(request({ state: "expired" }));
    expect(box.textContent).toContain("Der Befehl wurde nicht ausgeführt");
  });

  it("sends one answer for two quick taps", async () => {
    await show(request());
    const [once, session] = box.querySelectorAll("button");
    await act(async () => {
      once!.click();
      session!.click();
    });
    expect(onAnswer.mock.calls).toEqual([["r1", { choices: ["once"] }]]);
    expect(buttons()).toEqual([]);
    expect(box.textContent).toContain("Sending your answer");
  });

  it("says so when the tap came too late or was lost", async () => {
    await show(request());
    onAnswer.mockResolvedValueOnce(false);
    await tap("Allow once");
    expect(box.textContent).toContain("Your tap changed nothing");
    onAnswer.mockRejectedValueOnce(new Error("gone"));
    await tap("Allow once");
    expect(box.textContent).toContain("was not confirmed");
  });

  it("loses its buttons offline, at the deadline and after any outcome", async () => {
    vi.useFakeTimers();
    await show(request(), false);
    expect(buttons()).toEqual([]);
    await show(request({ expiresAt: Date.now() + 2_000 }));
    expect(buttons()).toHaveLength(4);
    expect(box.textContent).toContain("0:02 left");
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(buttons()).toEqual([]);
    expect(box.textContent).toContain("Time ran out");
    for (const [change, text] of [
      [{ state: "answered", answer: { choices: ["session"] } }, "for this s"],
      [{ state: "answered" }, "Answered"],
      [{ state: "expired" }, "The command was not run"],
      [{ state: "closed" }, "No longer open"],
      [{ state: "answering" }, "Sending"],
    ] as const) {
      await show(
        request(
          "answer" in change
            ? { ...change, answer: { choices: [...change.answer.choices] } }
            : change,
        ),
      );
      expect(buttons()).toEqual([]);
      expect(box.textContent).toContain(text);
    }
  });

  it("counts down the five minutes the gateway gives, on its clock", async () => {
    vi.useFakeTimers();
    await show(request({ expiresAt: Date.now() + 300_000 }));
    expect(box.textContent).toContain("5:00 left");
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(box.textContent).toContain("3:59 left");
    await act(() => vi.advanceTimersByTimeAsync(238_000));
    expect(box.textContent).toContain("0:01 left");
    expect(buttons()).toHaveLength(4);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(buttons()).toEqual([]);
  });

  it("collects several choices before it sends them", async () => {
    await show(
      request({
        ...{ kind: "clarify", body: "Which?", multiple: true, freeText: true },
        choices: ["A", "B", "C"].map((label, id) => ({ id: `${id}`, label })),
      }),
    );
    await tap("A");
    await tap("C");
    expect(onAnswer).not.toHaveBeenCalled();
    await tap("Send");
    expect(onAnswer).toHaveBeenCalledWith("r1", { choices: ["0", "2"] });
  });
});

describe("typed answers", () => {
  it.each([
    ["yes", "once"],
    [" Ja ", "once"],
    ["NO", "deny"],
    ["nein", "deny"],
  ])("%j answers the only open request", (text, choice) => {
    expect(typedAnswer(text, [request()])).toEqual({
      ...{ id: "r1", answer: { choices: [choice] } },
    });
    expect(typedAnswer(text, [])).toBeUndefined();
    expect(typedAnswer(text, [request(), request({ id: "r2" })])).toBe(
      "several",
    );
  });

  it("never takes a spoken word, a sentence or a lasting permission", () => {
    for (const text of [`${SPOKEN_MARK}yes`, "yes please", "always", "immer"])
      expect(typedAnswer(text, [request()])).toBeUndefined();
  });
});

describe("sync", () => {
  let database = 0;
  const page = (
    change: Partial<HermesChannelSyncResult> = {},
  ): HermesChannelSyncResult => ({
    ...{ storeId: "s", latestSeq: 0, messages: [], ...change },
  });
  const setup = async (first: HermesChannelSyncResult) => {
    const db = openChannelDatabase(`requests-${++database}`);
    const client = {
      syncChannel: vi.fn<ChannelClient["syncChannel"]>(),
      sendChannelMessage: vi.fn<ChannelClient["sendChannelMessage"]>(),
      readChannelFile: vi.fn<ChannelClient["readChannelFile"]>(),
      readFile: vi.fn<ChannelClient["readFile"]>(),
      directRoute: vi.fn<ChannelClient["directRoute"]>(),
      saveChannel: vi.fn<ChannelClient["saveChannel"]>(),
      answerChannelRequest: vi.fn<ChannelClient["answerChannelRequest"]>(),
    };
    client.syncChannel.mockResolvedValueOnce(first).mockResolvedValue(page());
    const engine = new ChannelSync(db);
    engine.setClient(client);
    await engine.trigger();
    return { db, client, engine };
  };

  it("keeps requests over a reload and updates them by their cursor", async () => {
    const now = Date.now() - 3_600_000; // The bridge's clock is an hour behind.
    const { db, client, engine } = await setup(
      page({
        ...{ requestsSeq: 4, now },
        requests: [request({ expiresAt: now + 60_000 })],
      }),
    );
    const [item] = engine.snapshot().requests;
    expect(Math.abs(item!.expiresAt! - Date.now() - 60_000)).toBeLessThan(
      5_000,
    );
    expect(hasOpenRequest(engine.snapshot(), "phone")).toBe(true);
    expect(hasOpenRequest(engine.snapshot(), "garden")).toBe(false);

    const reloaded = new ChannelSync(db);
    client.syncChannel.mockReset().mockResolvedValueOnce(
      page({
        requestsSeq: 5,
        requests: [
          request({ state: "answered", answer: { choices: ["once"] } }),
        ],
      }),
    );
    client.syncChannel.mockResolvedValue(page());
    reloaded.setClient(client);
    await reloaded.trigger();
    expect(client.syncChannel.mock.calls[0]?.[3]).toBe(4);
    expect(reloaded.snapshot().requests).toMatchObject([{ state: "answered" }]);
    expect(hasOpenRequest(reloaded.snapshot(), "phone")).toBe(false);
  });

  it("forgets requests of a replaced store", async () => {
    const { client, engine } = await setup(
      page({ requestsSeq: 4, requests: [request()] }),
    );
    client.syncChannel.mockResolvedValue(page({ storeId: "new" }));
    await engine.trigger();
    expect(engine.snapshot().requests).toEqual([]);
    expect(client.syncChannel.mock.lastCall?.[3]).toBe(0);
  });

  it("never stores or repeats a tap", async () => {
    const { client, engine } = await setup(
      page({ requestsSeq: 1, requests: [request()] }),
    );
    client.answerChannelRequest.mockRejectedValueOnce(new Error("lost"));
    await expect(engine.answer("r1", { choices: ["once"] })).rejects.toThrow();
    engine.setClient(null);
    await expect(engine.answer("r1", { choices: ["once"] })).rejects.toThrow();
    engine.setClient({ ...client });
    await engine.trigger();
    expect(client.answerChannelRequest).toHaveBeenCalledTimes(1);
    expect(engine.snapshot().replies).toEqual([]);
  });

  it("does not send an older unsent yes while a request is open", async () => {
    const { client, engine } = await setup(page());
    client.sendChannelMessage.mockRejectedValue(new Error("offline"));
    const id = await engine.enqueue("phone", "yes", []);
    await vi.waitFor(() => expect(engine.snapshot().errors.size).toBe(1));
    client.syncChannel.mockResolvedValueOnce(
      page({ requestsSeq: 1, requests: [request()] }),
    );
    await engine.trigger();
    expect(await engine.retry(id)).toBe(false);
    expect(client.sendChannelMessage).toHaveBeenCalledTimes(1);
    expect(engine.snapshot().errors.get(id)).toContain("Tap its card");
  });

  it("falls back to the text of an old bridge or plugin", () => {
    const text = "Run it? Reply `/approve` or `/deny`";
    const state = {
      ...EMPTY_CHANNEL,
      messages: [{ seq: 1, id: "m1", from: "agent", text, files: [], at: 1 }],
    } as typeof EMPTY_CHANNEL;
    expect(hasOpenRequest(state, "phone")).toBe(true);
    const settled = { ...state, requests: [request({ state: "expired" })] };
    expect(hasOpenRequest(settled, "phone")).toBe(false);
  });
});
