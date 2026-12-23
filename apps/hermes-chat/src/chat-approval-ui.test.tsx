// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatApproval } from "./components/RequestCard";
import type { HermesChatEvent } from "./lib/api";
import { applyEvent, emptyChat } from "./lib/chat";

type Item = Parameters<typeof ChatApproval>[0]["item"];

let root: Root;
let box: HTMLElement;
const onAnswer = vi.fn<Parameters<typeof ChatApproval>[0]["onAnswer"]>();

/** The card after these events, as the chat renders it. */
const show = (
  asked: Partial<HermesChatEvent & { type: "approval.request" }> = {},
  after: HermesChatEvent[] = [],
  online = true,
) => {
  const request: HermesChatEvent = {
    ...{ type: "approval.request", command: "rm -rf **build** \u202e" },
    ...{ description: "recursive delete", requestId: "srq-1/a" },
    choices: ["once", "session", "always", "deny"],
    ...asked,
  };
  const { items } = [request, ...after].reduce(applyEvent, emptyChat());
  const item = items.find((entry) => entry.kind === "approval") as Item;
  return act(async () =>
    root.render(
      <ChatApproval item={item} online={online} onAnswer={onAnswer} />,
    ),
  );
};
const buttons = () =>
  [...box.querySelectorAll("button")].map((b) => b.textContent);
const closed = { type: "status", text: "working…", closedRequest: "srq-1" };
const close = (outcome?: string) =>
  [{ ...closed, outcome }] as HermesChatEvent[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  box = document.createElement("div");
  root = createRoot(box);
  onAnswer.mockReset().mockResolvedValue(true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows the whole command, the reason and the offered choices", async () => {
  await show();
  expect(box.querySelector("code")!.textContent).toBe(
    "rm -rf **build** ⟨U+202E⟩",
  );
  expect(box.textContent).toContain("recursive delete");
  expect(buttons()).toEqual([
    ...["Allow once", "Allow for this session", "Deny", "Always allow"],
  ]);
  expect(box.querySelector(".approval-always button")!.textContent).toBe(
    "Always allow",
  );
  // No time limit was given, so none is invented.
  expect(box.textContent).not.toMatch(/left to answer|Open until/);
  await show({ choices: ["once", "deny"], secondsLeft: 300 });
  expect(buttons()).toEqual(["Allow once", "Deny"]);
  expect(box.textContent).toContain("5:00 left to answer");
});

it("sends the id of this request, once for two quick taps", async () => {
  await show();
  await act(async () => {
    const [once, session] = box.querySelectorAll("button");
    once!.click();
    session!.click();
  });
  expect(onAnswer.mock.calls).toEqual([["srq-1/a", "once"]]);
  expect(buttons()).toEqual([]);
});

it("has no buttons once it ended, offline, or without an id", async () => {
  const ends: [HermesChatEvent[], string][] = [
    [close("once"), "Allowed once"],
    [close("deny"), "Denied"],
    [close("expired"), "The command was not run"],
    [close(), "No longer open"],
    [[{ type: "message.complete", text: "" }], "No longer open"],
  ];
  for (const [after, text] of ends) {
    await show({}, after);
    expect(buttons()).toEqual([]);
    expect(box.textContent).toContain(text);
  }
  await show({}, [], false);
  expect(buttons()).toEqual([]);
  expect(box.textContent).toContain("Reconnect to answer");
  for (const old of [{ requestId: undefined }, { choices: undefined }]) {
    await show(old);
    expect(buttons()).toEqual([]);
    expect(box.textContent).toContain("Update the bridge");
  }
  expect(onAnswer).not.toHaveBeenCalled();
});

it("speaks German on a German phone", async () => {
  vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");
  await show();
  expect(buttons()).toContain("Einmal erlauben");
  await show({ requestId: undefined });
  expect(box.textContent).toContain("Aktualisiere die Bridge");
});
