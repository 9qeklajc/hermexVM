// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ArtifactSheet } from "./components/ArtifactSheet";
import type { Artifact } from "./lib/artifacts";

const mocks = vi.hoisted(() => ({
  ...{ download: vi.fn(), openFile: vi.fn(), share: vi.fn() },
}));
vi.mock("./lib/channel-native", async (original) => ({
  ...(await original<object>()),
  ...{ hasNativeChannel: true, channelNative: { openFile: mocks.openFile } },
}));
vi.mock("./lib/channel-file", async (original) => ({
  ...(await original<object>()),
  cachedChannelFile: async () => null,
  downloadChannelFile: mocks.download,
}));
vi.mock("@capacitor/share", () => ({ Share: { share: mocks.share } }));

it("downloads a file of a chat only on a tap, then opens and shares it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const details = {
    ...{ sizeBytes: 3, sha256: "1".repeat(64), mimeType: "image/png" },
  };
  const client = { getFile: vi.fn(async () => details) };
  const connection = { client, signal: new AbortController().signal };
  const item: Artifact = {
    ...{ key: "k", name: "cat.png", from: "agent", at: 1 },
    ...{ state: "available", fileId: "media/cat.png" },
  };
  mocks.download.mockResolvedValue({ path: "cache/cat.png", uri: "file:///c" });
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const tap = (text: string) =>
    act(async () =>
      [...box.querySelectorAll("button")]
        .find((node) => node.textContent === text)!
        .click(),
    );
  await act(async () =>
    root.render(
      <ArtifactSheet
        item={item}
        client={client as never}
        connection={connection as never}
        namespace="n"
        onClose={() => {}}
      />,
    ),
  );
  expect(client.getFile).toHaveBeenCalledWith("media/cat.png");
  expect(mocks.download).not.toHaveBeenCalled();
  await tap("Download");
  expect(mocks.download.mock.calls[0]!.slice(0, 4)).toEqual([
    ...[connection, "n", { kind: "file", id: "media/cat.png" }],
    { name: "cat.png", ...details },
  ]);
  await tap("Open");
  expect(mocks.openFile).toHaveBeenCalledWith({
    ...{ path: "cache/cat.png", mimeType: "image/png" },
  });
  await tap("Share");
  expect(mocks.share).toHaveBeenCalledWith({ files: ["file:///c"] });
  await act(async () => root.unmount());
});
