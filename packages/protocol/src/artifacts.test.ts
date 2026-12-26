import { describe, expect, it } from "vitest";
import {
  findArtifactRefs,
  hermesArtifactKind,
  matchesArtifactFilter,
} from "./artifacts.js";

const names = (from: "client" | "agent", text: string) =>
  findArtifactRefs(from, text).map(({ name, path, fileId, url }) => [
    name,
    path ?? fileId ?? url,
  ]);

describe("references to files in a message", () => {
  it("finds what the app writes for uploads, also with odd names", () => {
    const text = [
      "[file: Plan (final) [v2].pdf (2048 bytes) at /files/Plan (final) [v2].pdf]",
      "[file: raw (1 bytes) at raw]",
      "What do you think?",
    ].join("\n");
    expect(findArtifactRefs("client", text)).toEqual([
      {
        text: text.split("\n")[0],
        name: "Plan (final) [v2].pdf",
        path: "/files/Plan (final) [v2].pdf",
        sizeBytes: 2048,
      },
      {
        text: "[file: raw (1 bytes) at raw]",
        name: "raw",
        path: "raw",
        sizeBytes: 1,
      },
    ]);
  });

  it("finds files that arrived over other platforms", () => {
    expect(
      names(
        "client",
        [
          "[The user sent a document: 'Lease.pdf'. It is saved at: /cache/doc_1.pdf. Its text is not inlined here (it's a binary format such as PDF or DOCX).]",
          "[The user sent a text document: 'a.txt'. Its content has been included below. The file is also saved at: /cache/a.txt]",
          "[The user sent an audio file attachment: 'song.mp3'. It is saved at: /cache/s.mp3. Its content is not inlined here.]",
          "[The user sent a voice message: /cache/v.ogg (duration: 0:12)]",
          "@image:`/cache/my photo.jpg`",
        ].join("\n"),
      ),
    ).toEqual([
      ["Lease.pdf", "/cache/doc_1.pdf"],
      ["a.txt", "/cache/a.txt"],
      ["song.mp3", "/cache/s.mp3"],
      ["v.ogg", "/cache/v.ogg"],
      ["my photo.jpg", "/cache/my photo.jpg"],
    ]);
  });

  it("finds what an agent delivers, generates or shows", () => {
    expect(
      names(
        "agent",
        [
          "Done: **MEDIA:/out/report.pdf**, MEDIA:`/out/my data.csv` and MEDIA:/out/big map.png.",
          "MEDIA:/a.pngMEDIA:/b.png",
          "![A cat](hermex-file://gen%20cat.png) ![x](https://example.org/p/pic.webp?w=2)",
          "![Chart](https://example.org/chart)",
        ].join("\n"),
      ),
    ).toEqual([
      ["report.pdf", "/out/report.pdf"],
      ["my data.csv", "/out/my data.csv"],
      ["big map.png", "/out/big map.png"],
      ["a.png", "/a.png"],
      ["b.png", "/b.png"],
      ["gen cat.png", "gen cat.png"],
      ["pic.webp", "https://example.org/p/pic.webp?w=2"],
      ["Chart", "https://example.org/chart"],
    ]);
  });

  it("ignores quotes, code, ordinary links and the other side's syntax", () => {
    const upload = "[file: a.pdf (3 bytes) at /files/a.pdf]";
    expect(
      findArtifactRefs("client", `Replying to You:\n> ${upload}\n\nOK`),
    ).toEqual([]);
    expect(findArtifactRefs("agent", upload)).toEqual([]);
    expect(findArtifactRefs("client", "MEDIA:/a.png")).toEqual([]);
    expect(
      findArtifactRefs(
        "agent",
        "```\nMEDIA:/a.png\n```\n`![x](https://e.org/x.png)` [docs](https://e.org/x.pdf) MEDIA: tags",
      ),
    ).toEqual([]);
  });

  it("counts a repeated reference once and survives hostile text", () => {
    expect(
      names("agent", "MEDIA:/a.png\nagain: MEDIA:/a.png\n![](hermex-file://%)"),
    ).toEqual([
      ["a.png", "/a.png"],
      ["%", "%"],
    ]);
    const started = Date.now();
    for (const part of ["[", "![](", "`", "MEDIA:/a ", "MEDIA:", "@image:`"])
      findArtifactRefs("agent", `${part.repeat(40_000)}](http hermex-file://`);
    findArtifactRefs("client", `[The user sent ${"'. ".repeat(40_000)}`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("search", () => {
  it("matches every word of the name in any order, and the kind", () => {
    const file = { name: "Quarterly Räport 2026.PDF" };
    expect(matchesArtifactFilter(file, {})).toBe(true);
    expect(matchesArtifactFilter(file, { query: " 2026 räport " })).toBe(true);
    expect(matchesArtifactFilter(file, { query: "2026 invoice" })).toBe(false);
    expect(matchesArtifactFilter(file, { kind: "document" })).toBe(true);
    expect(matchesArtifactFilter(file, { kind: "image" })).toBe(false);
  });

  it("trusts a precise type before the extension", () => {
    expect(hermesArtifactKind("voice.webm", "audio/webm")).toBe("audio");
    expect(hermesArtifactKind("clip.webm")).toBe("video");
    expect(hermesArtifactKind("a.apk", "application/octet-stream")).toBe(
      "other",
    );
    expect(hermesArtifactKind("notes", "text/plain")).toBe("document");
  });
});
