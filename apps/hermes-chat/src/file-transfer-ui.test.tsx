// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HermesDirectFailure } from "@contexcgi/client";
import { FileTransferSettings } from "./components/FileTransfer";
import { directPort, fipsAddresses, transferMode } from "./lib/direct";

vi.mock("./lib/direct", async (original) => ({
  ...(await original<object>()),
  hasDirect: true,
}));

const BRIDGE = "b";
let page: HTMLElement;
let root: Root;
const client = {
  directProblem: null as HermesDirectFailure | null,
  testDirect: vi.fn(),
};

const render = () =>
  act(async () =>
    root.render(<FileTransferSettings bridge={BRIDGE} client={client} />),
  );
const field = () => page.querySelector<HTMLInputElement>("input")!;
const button = () => page.querySelector("button")!;
const type = (text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const leave = () =>
  act(async () => {
    field().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
const choose = (mode: string) =>
  act(async () => {
    const select = page.querySelector("select")!;
    select.value = mode;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  client.directProblem = null;
  client.testDirect.mockReset().mockResolvedValue({ ok: true, ms: 23 });
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});
afterEach(async () => {
  await act(async () => root.unmount());
  page.remove();
});

it("uses the direct path automatically and remembers another choice", async () => {
  expect(transferMode()).toBe("auto");
  await render();
  const select = page.querySelector("select")!;
  expect([...select.options].map(({ text }) => text)).toEqual([
    "Automatic",
    "FIPS only",
    "ContextVM only",
  ]);
  await choose("contextvm");
  expect(transferMode()).toBe("contextvm");
  expect(page.querySelector("input")).toBeNull();
  localStorage.setItem("file-transfer", "nonsense");
  expect(transferMode()).toBe("auto");
});

it("shows which address is in use, and who set it", async () => {
  await render();
  expect(page.textContent).toContain("announces its address with the first");
  directPort(BRIDGE).announced({ host: "fd00::1", port: 13010 });
  await render();
  expect(page.textContent).toContain(
    "In use: [fd00::1]:13010, announced by the bridge.",
  );
  await type(" fd00::2 ");
  await leave();
  expect(field().value).toBe("[fd00::2]");
  expect(page.textContent).toContain("In use: [fd00::2]:13010, set manually.");
  await type("http://My-Server.fips/");
  await leave();
  expect(field().value).toBe("my-server.fips");
  expect(page.textContent).toContain(
    "In use: my-server.fips:13010, set manually.",
  );
  await type("");
  await leave();
  expect(page.textContent).toContain("announced by the bridge");
  expect(fipsAddresses(BRIDGE).set).toBeNull();
});

it("explains a wrong address and keeps the one in use", async () => {
  await render();
  await type("192.0.2.1:13010");
  expect(page.querySelector("[role=alert]")).toBeNull();
  await act(async () => button().click());
  expect(page.querySelector("[role=alert]")!.textContent).toContain("IPv6");
  expect(field().getAttribute("aria-invalid")).toBe("true");
  expect(client.testDirect).not.toHaveBeenCalled();
  expect(fipsAddresses(BRIDGE).set).toBeNull();
});

it("keeps an address when the screen closes before the field is left", async () => {
  await render();
  await type("[fd00::2]:9000");
  await act(async () => root.render(null));
  expect(fipsAddresses(BRIDGE).set).toEqual({ host: "fd00::2", port: 9000 });
});

it("does not leave the field, which moves the button, while it is pressed", async () => {
  await render();
  const press = new MouseEvent("mousedown", {
    bubbles: true,
    cancelable: true,
  });
  await act(async () => button().dispatchEvent(press));
  expect(press.defaultPrevented).toBe(true);
});

it("tests the typed address and shows the round trip", async () => {
  await render();
  await type("[fd00::2]:9000");
  client.testDirect.mockImplementation(async () => {
    expect(directPort(BRIDGE).address()).toEqual({
      host: "fd00::2",
      port: 9000,
    });
    return { ok: true, ms: 23 };
  });
  await act(async () => button().click());
  expect(page.querySelector("[role=status]")!.textContent).toBe(
    "FIPS works. The bridge answered in 23 ms.",
  );
  // The result belongs to that address only.
  await type("");
  await leave();
  expect(page.querySelector("[role=status]")).toBeNull();
});

it.each<[HermesDirectFailure, string]>([
  ["no-vpn", "Turn on FIPS on this phone"],
  ["no-ticket", "did not prepare the test"],
  ["not-offered", "does not offer FIPS. It needs an update"],
  ["not-listening", "not listening"],
  ["name-not-found", "does not know this name"],
  ["no-route", "no route to this address"],
  ["not-allowed", "Allow hermexVM in the VPN app"],
  ["no-answer", "firewall"],
  ["refused", "refused"],
  ["wrong-host", "file port that the bridge announces"],
  ["failed", "broke off"],
])("says what to do about %s", async (reason, words) => {
  client.testDirect.mockResolvedValue({ ok: false, reason });
  await render();
  await act(async () => button().click());
  expect(page.querySelector("[role=status]")!.textContent).toContain(words);
});

it("says why the last transfer did not use FIPS", async () => {
  client.directProblem = "no-answer";
  await render();
  expect(page.textContent).toContain(
    "The last transfer used ContextVM. No answer in time.",
  );
  await choose("fips");
  expect(page.textContent).not.toContain("The last transfer");
});
