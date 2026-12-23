import { describe, expect, it } from "vitest";
import { speechPieces } from "./speechPieces";

const texts = (text: string) => speechPieces(text).map((piece) => piece.text);

describe("cutting a reply into pieces", () => {
  it.each([
    [
      "Ich habe das geprüft. Der Termin ist frei! Soll ich ihn eintragen?",
      [
        "Ich habe das geprüft.",
        "Der Termin ist frei!",
        "Soll ich ihn eintragen?",
      ],
    ],
    [
      "I looked it up for you. The meeting is at 2:30 p.m. on Monday. All good so far.",
      [
        "I looked it up for you.",
        "The meeting is at 2:30 p.m. on Monday.",
        "All good so far.",
      ],
    ],
    // Abbreviations, dates, numbers and addresses.
    [
      "Nimm z. B. den Zug um 8.30 Uhr. Dr. Weber kommt am 14. Dezember.",
      ["Nimm z. B. den Zug um 8.30 Uhr.", "Dr. Weber kommt am 14. Dezember."],
    ],
    [
      "Das kostet ca. 1.250,50 Euro inkl. Versand. Siehe example.org/a.b?c=d für mehr.",
      [
        "Das kostet ca. 1.250,50 Euro inkl. Versand.",
        "Siehe example.org/a.b?c=d für mehr.",
      ],
    ],
    [
      "Mr. Smith met J. Doe, i.e. the owner. They agreed on version 1.2.3 today.",
      [
        "Mr. Smith met J. Doe, i.e. the owner.",
        "They agreed on version 1.2.3 today.",
      ],
    ],
    [
      "Er sagte: „Das geht so nicht.“ Dann ging er nach Hause.",
      ["Er sagte: „Das geht so nicht.“", "Dann ging er nach Hause."],
    ],
    // Short ones go with the next.
    ["Ja. Gern. Ich mache das sofort.", ["Ja. Gern. Ich mache das sofort."]],
    [
      "Das ist jetzt alles erledigt. Fertig.",
      ["Das ist jetzt alles erledigt.", "Fertig."],
    ],
    ["Ich arbeite daran.", ["Ich arbeite daran."]],
    ["", []],
    ["  ", []],
  ])("%j", (text, pieces) => {
    expect(texts(text)).toEqual(pieces);
  });

  it("starts with a clause when the first sentence is long", () => {
    expect(
      speechPieces(
        "Klar, ich hab kurz nachgesehen: Dein Termin ist morgen um 14:30 Uhr, und du brauchst ungefähr 25 Minuten bis dorthin.",
      ),
    ).toEqual([
      {
        text: "Klar, ich hab kurz nachgesehen: Dein Termin ist morgen um 14:30 Uhr,",
        ends: false,
      },
      { text: "und du brauchst ungefähr 25 Minuten bis dorthin.", ends: true },
    ]);
    expect(
      texts(
        "Sure, I just had a look: your appointment is tomorrow at 2:30 pm, and it takes about 25 minutes to get there.",
      )[0],
    ).toBe("Sure, I just had a look: your appointment is tomorrow at 2:30 pm,");
  });

  it("loses and repeats nothing, and stays within the limits", () => {
    const samples = [
      "Kurz gesagt: " + "Wort ".repeat(300) + "Ende.",
      "Eins, zwei, drei – vier; fünf: sechs, ".repeat(40),
      "Die Zahl 14 500 und 1,5 Prozent, z. B. im Jan. und Feb. des Jahres. ".repeat(
        12,
      ),
      "x".repeat(900),
      "😀".repeat(300),
    ];
    for (const sample of samples) {
      const cut = texts(sample);
      expect(cut.join("").replace(/\s/g, "")).toBe(sample.replace(/\s/g, ""));
      expect(Math.max(...cut.map((piece) => piece.length))).toBeLessThan(200);
      expect(cut[0]!.length).toBeLessThanOrEqual(120);
      for (const piece of cut) expect(piece).not.toMatch(/^[\udc00-\udfff]/);
    }
  });

  it("is fast on odd input", () => {
    const start = performance.now();
    for (const part of [". ", "a. ", ", ", "- ", "!? ", ".", "1 "])
      speechPieces(part.repeat(10_000));
    expect(performance.now() - start).toBeLessThan(3_000);
  });
});
