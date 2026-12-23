import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  ContextWindows,
  type ContextWindow,
  type ResolveContextWindow,
} from "./context-window.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "hermex-context-window-"));
  await writeFile(join(home, "config.yaml"), "");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

it("asks Hermes once per model and provider, and again after a config change", async () => {
  const resolve = vi.fn<ResolveContextWindow>(({ provider }) =>
    Promise.resolve({ size: provider === "codex" ? 500_000 : 1_000_000 }),
  );
  const windows = new ContextWindows(resolve);
  const route = { home, model: "sol" };
  expect(await windows.load({ ...route, provider: "codex" })).toEqual({
    size: 500_000,
  });
  expect(await windows.load({ ...route, provider: "router" })).toEqual({
    size: 1_000_000,
  });
  expect(windows.get({ ...route, provider: "codex" })).toEqual({
    size: 500_000,
  });
  expect(resolve).toHaveBeenCalledTimes(2);
  await utimes(join(home, "config.yaml"), 1, 1);
  expect(windows.get({ ...route, provider: "codex" })).toEqual({});
  await windows.load({ ...route, provider: "codex" });
  expect(resolve).toHaveBeenCalledTimes(3);
});

it("keeps a failure unknown and tries again later, one lookup at a time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let running = 0;
  const answers: (ContextWindow | Error)[] = [new Error("no key"), { size: 5 }];
  const windows = new ContextWindows(async () => {
    expect(++running).toBe(1);
    await Promise.resolve();
    running--;
    const answer = answers.shift() ?? { size: 7 };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const route = { home, model: "sol" };
  const [failed, other] = await Promise.all([
    windows.load(route),
    windows.load({ home, model: "luna" }),
  ]);
  expect([failed, other]).toEqual([{}, { size: 5 }]);
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
  vi.setSystemTime(Date.now() + 6 * 60_000);
  expect(windows.get(route)).toEqual({});
  await expect.poll(() => windows.get(route)).toEqual({ size: 7 });
});

it("knows nothing without a Hermes install", async () => {
  expect(await new ContextWindows().load({ home, model: "sol" })).toEqual({});
});
