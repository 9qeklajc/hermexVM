import { expect, it } from "vitest";
import {
  cachedRouteStack,
  goBack,
  openChannel,
  START,
  type Screen,
} from "./navigation";

const chats: Screen = { kind: "chats", agentId: "a", agentName: "A" };

it("goes back within a section, then to the channels, then out", () => {
  const stack: Screen[] = [{ kind: "agents" }, chats];
  const agents = goBack(stack)!;
  expect(agents).toEqual([{ kind: "agents" }]);
  expect(goBack(agents)).toEqual(START);
  expect(goBack(START)).toBeNull();
});

it("opens a tapped channel from anywhere with the list below it", () => {
  const garden = openChannel([{ kind: "agents" }, chats], "garden");
  expect(garden).toEqual([
    { kind: "channels" },
    { kind: "channel", channel: "garden" },
  ]);
  // The same channel keeps its screen, another one replaces it.
  expect(openChannel(garden, "garden")).toBe(garden);
  expect(openChannel(garden, "phone").at(-1)).toEqual({
    kind: "channel",
    channel: "phone",
  });
  expect(goBack(garden)).toEqual(START);
});

it("starts at the channels unless a chat was open", () => {
  expect(cachedRouteStack(null)).toEqual(START);
  expect(cachedRouteStack({ kind: "start" })).toEqual(START);
  const route = { kind: "chats", agentId: "a", agentName: "A" } as const;
  expect(cachedRouteStack(route)).toEqual([{ kind: "agents" }, route]);
});

it("goes back from the files to the channels", () => {
  const files: Screen = { kind: "artifacts" };
  expect(goBack([files, { kind: "channel", channel: "a", seq: 3 }])).toEqual([
    files,
  ]);
  expect(goBack([files])).toEqual(START);
});
