import { afterEach, expect, it, vi } from "vitest";
import { holdScreen } from "./screen";

const flag = vi.hoisted(() =>
  vi.fn<(options: { on: boolean }) => Promise<void>>(async () => {}),
);
vi.mock("./channel-native", () => ({
  hasNativeChannel: true,
  channelNative: { keepScreenOn: flag },
}));
const calls = () => flag.mock.calls.map(([{ on }]) => on);
afterEach(() => flag.mockReset().mockResolvedValue(undefined));

it("keeps the screen on until the last one lets go", () => {
  const name = holdScreen();
  const talk = holdScreen();
  name();
  expect(calls()).toEqual([true]);
  const reading = holdScreen();
  talk();
  expect(calls()).toEqual([true]);
  reading();
  expect(calls()).toEqual([true, false]);
});

it("counts nobody out twice", () => {
  const first = holdScreen();
  const second = holdScreen();
  first();
  first();
  expect(calls()).toEqual([true]);
  second();
  expect(calls()).toEqual([true, false]);
});

it("survives a window that is gone", async () => {
  flag.mockRejectedValue(new Error("no activity"));
  holdScreen()();
  await Promise.resolve();
  expect(calls()).toEqual([true, false]);
});
