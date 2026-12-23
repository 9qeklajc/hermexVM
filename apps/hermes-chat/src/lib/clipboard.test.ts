import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./clipboard";

function fakeDocument(copied = true) {
  const area = {
    value: "",
    readOnly: false,
    style: {} as Record<string, string>,
    select: vi.fn(),
    remove: vi.fn(),
  };
  const execCommand = vi.fn(() => copied);
  vi.stubGlobal("document", {
    createElement: () => area,
    body: { appendChild: vi.fn() },
    execCommand,
  });
  return { area, execCommand };
}

afterEach(() => vi.unstubAllGlobals());

describe("copyText", () => {
  it("uses the Clipboard API where it works", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { execCommand } = fakeDocument();
    await copyText("hello");
    expect(writeText).toHaveBeenCalledWith("hello");
    expect(execCommand).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", {}],
    [
      "denied",
      { clipboard: { writeText: () => Promise.reject(new Error("denied")) } },
    ],
  ])("falls back when the Clipboard API is %s", async (_, navigator) => {
    vi.stubGlobal("navigator", navigator);
    const { area, execCommand } = fakeDocument();
    await copyText("line one\nline two");
    expect(area.value).toBe("line one\nline two");
    expect(area.select).toHaveBeenCalled();
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(area.remove).toHaveBeenCalled();
  });

  it("removes the temporary text even if the fallback throws", async () => {
    vi.stubGlobal("navigator", {});
    const { area, execCommand } = fakeDocument();
    execCommand.mockImplementation(() => {
      throw new Error("denied");
    });
    await expect(copyText("private")).rejects.toThrow("denied");
    expect(area.remove).toHaveBeenCalledOnce();
  });

  it("reports a refused copy instead of confirming it", async () => {
    vi.stubGlobal("navigator", {});
    const { area } = fakeDocument(false);
    await expect(copyText("x")).rejects.toThrow();
    expect(area.remove).toHaveBeenCalled();
  });
});
