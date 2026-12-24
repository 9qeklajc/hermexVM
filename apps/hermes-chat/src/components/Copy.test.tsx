// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SelectTextSheet } from "./Copy";
import { Markdown } from "./Markdown";
import { MessageActions, useMessagePress } from "./MessageActions";

const copyText = vi.hoisted(() => vi.fn());
vi.mock("../lib/clipboard", () => ({ copyText }));

let root: Root;
let box: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  copyText.mockReset().mockResolvedValue(undefined);
  box = document.createElement("div");
  document.body.append(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const render = (node: ReactNode) => act(async () => root.render(node));
const click = (selector: string) =>
  act(async () => box.querySelector<HTMLElement>(selector)!.click());

const text = "Run `/tmp/a.sh`:\n\n```sh\necho 1\n\necho 2\n```";

it("copies a code block exactly and says so", async () => {
  await render(<Markdown text={text} />);
  await click(".md-copy");
  expect(copyText.mock.calls).toEqual([["echo 1\n\necho 2"]]);
  expect(box.querySelector(".md-copy")!.textContent).toBe("Copied");
  // The parent renders again all the time while an agent works.
  await render(<Markdown text={text} />);
  expect(box.querySelector(".md-copy")!.textContent).toBe("Copied");
});

it("copies short code on a tap", async () => {
  await render(<Markdown text={text} />);
  await click(".md-code");
  expect(copyText.mock.calls).toEqual([["/tmp/a.sh"]]);
  expect(box.querySelector(".md-code-note")!.textContent).toBe("Copied");
});

it("says when copying was refused", async () => {
  copyText.mockRejectedValue(new Error("no"));
  await render(<Markdown text={text} />);
  await click(".md-copy");
  expect(box.querySelector(".md-copy")!.textContent).toBe("Failed");
});

it("does not open the message actions from the copy button", async () => {
  vi.useFakeTimers();
  const open = vi.fn();
  function Row() {
    const press = useMessagePress({
      ...{ author: "Agent", text, enabled: true, onOpen: open },
    });
    return (
      <div {...press}>
        <Markdown text={text} />
      </div>
    );
  }
  await render(<Row />);
  const hold = async (selector: string) => {
    const down = new MouseEvent("pointerdown", { bubbles: true });
    await act(async () => {
      box.querySelector(selector)!.dispatchEvent(down);
      vi.advanceTimersByTime(600);
    });
  };
  await hold(".md-copy");
  expect(open).not.toHaveBeenCalled();
  await hold(".md-pre");
  expect(open).toHaveBeenCalledTimes(1);
});

it("shows a message for selecting and copies all of it", async () => {
  const close = vi.fn();
  await render(<SelectTextSheet text={text} onClose={close} />);
  expect(box.querySelector(".select-sheet-text")!.textContent).toContain(
    "/tmp/a.sh",
  );
  await click(".select-sheet-text");
  expect(close).not.toHaveBeenCalled();
  await click(".select-sheet-buttons button");
  expect(copyText.mock.calls).toEqual([[text]]);
  await click(".modal-backdrop");
  expect(close).toHaveBeenCalledTimes(1);
});

it("keeps the actions open when the long press ends", async () => {
  const close = vi.fn();
  await render(
    <MessageActions onClose={close}>
      <button type="button">Copy</button>
    </MessageActions>,
  );
  await click(".modal-backdrop");
  expect(close).not.toHaveBeenCalled();
  await act(async () => {
    box
      .querySelector(".modal-backdrop")!
      .dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  });
  await click(".modal-backdrop");
  expect(close).toHaveBeenCalledTimes(1);
});
