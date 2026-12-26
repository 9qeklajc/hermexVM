import { afterEach, expect, it, vi } from "vitest";
import {
  chatRows,
  opening,
  readThrough,
  unreadRows,
  resolvePlace,
} from "./position";
import {
  chatKey,
  channelKey,
  clearPlaces,
  loadPlace,
  savePlace,
  flushPlaces,
} from "./places";
const rows = [
  { id: 0, incoming: true, digest: "first" },
  { id: 2, incoming: false },
  { id: 5, incoming: true, digest: "second" },
  { id: 9, incoming: true },
];
const anchor = { id: 5, offset: 480 };

it("maps a locally finished answer across intervening tool ordinals without storing text", async () => {
  const local = chatRows([
    {
      id: "temporary",
      kind: "assistant",
      text: "sample reply",
      streaming: false,
    },
  ]);
  const pendingDigest = await local.rows[0]!.provisionalDigest!();
  const place = { through: -1, pendingDigest };
  expect(JSON.stringify(place)).not.toContain("sample reply");
  const settled = [
    { id: 7, incoming: true, digest: pendingDigest },
    { id: 10, incoming: true },
  ];
  expect(opening(settled, resolvePlace(settled, place), false).divider).toBe(
    10,
  );
});

it("distinguishes migration, following, and resuming inside the next reply", () => {
  expect(opening(rows, undefined, true)).toEqual({ reset: true });
  expect(opening(rows, { through: 9 }, false)).toEqual({});
  expect(opening(rows, { through: 9, anchor }, false)).toEqual({
    target: anchor,
  });
  expect(opening(rows, { through: 0, anchor }, false)).toEqual({
    target: anchor,
    divider: 5,
  });
  expect(
    opening(rows, { through: 0, anchor: { id: 0, offset: 20 } }, false),
  ).toEqual({ divider: 5, target: { id: 5, offset: -76 } });
  expect(unreadRows(rows, 0)).toEqual(rows.slice(2));
});
it("prefers explicit locations, fetches context across gaps and rejects stale ordinals", () => {
  expect(opening(rows, { through: 5 }, true, 0)).toEqual({
    target: { id: 0, offset: 0 },
  });
  expect(opening(rows.slice(2), { through: 2 }, true)).toEqual({ older: true });
  expect(opening(rows.slice(3), { through: 9, anchor }, true)).toEqual({
    older: true,
  });
  expect(
    opening(rows, { through: 9, anchor: { id: 1, offset: 2 } }, false),
  ).toEqual({});
  expect(opening(rows, { through: 10 }, false)).toEqual({ reset: true });
  expect(opening(rows, { through: 0, digest: "edited" }, false)).toEqual({
    reset: true,
  });
});
it("does not consume hidden, partial, offscreen, skipped or streaming answers", () => {
  const bounds = (id: number) => ({ top: 0, bottom: id * 100 });
  expect(readThrough(rows, 0, 600, false, bounds)).toBe(0);
  expect(readThrough(rows, 0, 400, true, bounds)).toBe(0);
  expect(readThrough(rows, 0, 600, true, bounds)).toBe(5);
  expect(
    readThrough(rows, 0, 600, true, (id) =>
      id === 5 ? { top: -800, bottom: -20 } : { top: 0, bottom: 3 },
    ),
  ).toBe(0);
  const live = chatRows([
    { id: "a", kind: "user", text: "hello", ordinal: 4 },
    { id: "b", kind: "assistant", text: "hi", streaming: true },
  ]);
  expect(live.rows[1]).toMatchObject({ pending: true, id: 5 });
  expect(readThrough(live.rows, 4, 900, true, bounds)).toBe(4);
});
afterEach(() => {
  clearPlaces("chat");
  clearPlaces("channel");
  vi.unstubAllGlobals();
});
it("scopes places by profile/agent/store, clears selectively and tolerates full storage", () => {
  const setItem = vi.fn(() => {
    throw Error("full");
  });
  vi.stubGlobal("localStorage", { setItem });
  const key = chatKey("one", "alpha", "same");
  savePlace(key, { anchor });
  for (const other of [
    chatKey("two", "alpha", "same"),
    chatKey("one", "beta", "same"),
    channelKey("one", "alpha", "same"),
  ])
    expect(loadPlace(other)).toBeUndefined();
  expect(setItem).not.toHaveBeenCalled();
  flushPlaces();
  expect(setItem).toHaveBeenCalledTimes(1);
  clearPlaces("chat", "two");
  expect(loadPlace(key)).toEqual({ anchor });
  clearPlaces("chat", "one");
  expect(loadPlace(key)).toBeUndefined();
  for (let i = 0; i < 200; i++)
    savePlace(chatKey("one", "a", String(i)), { anchor });
  expect(loadPlace(chatKey("one", "a", "0"))).toBeUndefined();
  expect(loadPlace(chatKey("one", "a", "199"))).toBeDefined();
});
