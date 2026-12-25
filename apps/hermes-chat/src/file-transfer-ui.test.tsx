// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { FileTransferSettings } from "./components/FileTransfer";
import { transferMode } from "./lib/direct";

vi.mock("./lib/direct", async (original) => ({
  ...(await original<object>()),
  hasDirect: true,
}));

afterEach(() => localStorage.clear());

it("uses the direct path automatically and remembers another choice", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  expect(transferMode()).toBe("auto");
  const page = document.body.appendChild(document.createElement("div"));
  const root = createRoot(page);
  await act(async () => root.render(<FileTransferSettings />));
  const select = page.querySelector("select")!;
  expect([...select.options].map(({ text }) => text)).toEqual([
    "Automatic",
    "FIPS only",
    "ContextVM only",
  ]);
  await act(async () => {
    select.value = "contextvm";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(transferMode()).toBe("contextvm");
  localStorage.setItem("file-transfer", "nonsense");
  expect(transferMode()).toBe("auto");
  await act(async () => root.unmount());
});
