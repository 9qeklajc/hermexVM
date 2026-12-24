import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./components/Markdown";
import {
  classifyMediaUrl,
  formatBridgeMediaMarkdown,
} from "./components/MediaRenderer";

const render = (text: string) =>
  renderToStaticMarkup(createElement(Markdown, { text }));

describe("media url classification and formatting", () => {
  it("classifies hermex-file image and video refs", () => {
    expect(classifyMediaUrl("hermex-file://gen-img-cat-1.png")).toEqual({
      kind: "image",
      fileId: "gen-img-cat-1.png",
    });
    expect(classifyMediaUrl("hermex-file://gen-vid-ball-1.mp4")).toEqual({
      kind: "video",
      fileId: "gen-vid-ball-1.mp4",
    });
  });

  it("classifies direct HTTP image and video URLs and data URIs", () => {
    expect(
      classifyMediaUrl("https://cdn.example.com/out/pic.webp?v=1"),
    ).toEqual({ kind: "image" });
    expect(classifyMediaUrl("https://cdn.example.com/out/clip.mp4")).toEqual({
      kind: "video",
    });
    expect(classifyMediaUrl("data:image/png;base64,AAAA")).toEqual({
      kind: "image",
    });
    expect(classifyMediaUrl("https://example.com/article")).toBeNull();
  });

  it("recognizes audio attachments without changing video handling", () => {
    expect(classifyMediaUrl("hermex-file://clip%201.opus")).toEqual({
      kind: "audio",
      fileId: "clip 1.opus",
    });
    expect(classifyMediaUrl("https://example.org/clip.mp3?q=2")).toEqual({
      kind: "audio",
    });
    expect(classifyMediaUrl("data:audio/wav;base64,AAAA")).toEqual({
      kind: "audio",
    });
  });
  it("formats bridge media markdown safely", () => {
    expect(formatBridgeMediaMarkdown("clip 1.mp4", "a [cool] video")).toBe(
      "![a cool video](hermex-file://clip%201.mp4)",
    );
  });

  it("renders a heading that contains a lone carriage return", () => {
    expect(render("# Build\rdone")).toContain("Build");
  });

  it("shows a malformed media reference as text", () => {
    const text = "![x](hermex-file://%zz.png)";
    expect(classifyMediaUrl("hermex-file://%zz.png")).toBeNull();
    expect(render(text)).toContain("%zz.png");
  });
});
