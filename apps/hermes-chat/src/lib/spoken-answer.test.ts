import { describe, expect, it, vi } from "vitest";
import {
  askAloud,
  isClearYes,
  questionAloud,
  soundsRisky,
  spokenQuestion,
  understand,
  type SpokenQuestion,
} from "./spoken-answer";

const ask = (
  body: string,
  labels: string[] = [],
  change: Partial<Parameters<typeof spokenQuestion>[0]> = {},
) =>
  spokenQuestion({
    ...{ id: "r1", body, freeText: true },
    choices: labels.map((label, index) => ({ id: String(index), label })),
    ...change,
  });
const CITY = ask("Which city do you like?", ["Berlin (Recommended)", "Rome"])!;
const YES_NO = ask("Is the meeting on Monday?", ["Yes", "No"])!;
const NAME = ask("Wie heißt die Katze?")!;
const choiceOf = (heard: string, question: SpokenQuestion) => {
  const result = understand(heard, question);
  return result.kind === "choice" ? result.answer.choices![0] : result.kind;
};

describe("which questions may be answered by voice", () => {
  it.each([
    ["Which city do you like?", ["Berlin", "Rome"]],
    ["Wie heißt die Katze?", []],
    ["Welche andere Farbe gefällt dir aus der Liste?", ["Blau", "Grün"]],
    ["Möchtest du die Antwort auf Deutsch?", ["Ja", "Nein"]],
    ["Is the meeting on **Monday**?", ["Yes", "No"]],
    ["Soll die Zusammenfassung kurz sein?", ["Ja", "Nein"]],
    ["Do you prefer tea or coffee?", []],
  ])("allows %j", (body, labels) => {
    expect(ask(body, labels)).not.toBeNull();
  });

  it.each([
    "Shall I delete the database?",
    "Soll ich die Datenbank löschen?",
    "Soll ich die Datenbank loeschen?",
    "Soll ich alle alten Einträge wegwerfen?",
    "Räume ich den Ordner auf?",
    "Setze ich den Server zurück?",
    "Fahre ich den Rechner herunter?",
    "Soll ich den Beitrag veröffentlichen?",
    "Is it fine to publish the page?",
    "Should the new version go live?",
    "Where should I deploy it?",
    "Soll ich den Branch mergen?",
    "Can I push to the main branch?",
    "Soll ich die E-Mail an Anna schicken?",
    "Shall I send it to Tom?",
    "Soll ich die Rechnung bezahlen?",
    "Shall I order the blue one?",
    "Kostet das zwanzig Euro?",
    "Darf ich auf die Kamera zugreifen, also den Zugriff erlauben?",
    "Shall I give Tom access?",
    "Wie lautet das Passwort dafür?",
    "What is the API key?",
    "Soll ich den Dienst neu starten?",
    "Shall I go ahead?",
    "Soll ich das jetzt machen?",
    "Soll ich so weitermachen?",
    "Bist du damit einverstanden?",
    "Soll ich die Einstellung ändern?",
    "Soll ich den Vertrag kündigen?",
    "Are you sure about that?",
  ])("leaves %j to a tap", (body) => {
    expect(ask(body, ["Yes", "No"])).toBeNull();
    expect(ask(body)).toBeNull();
  });

  it("looks at the choices, the title and the reason too", () => {
    expect(ask("What comes next then?", ["Wait", "Drop the table"])).toBeNull();
    expect(ask("What comes next then?", [], { title: "/new" })).toBeNull();
    expect(ask("Is that all right?", [], { description: "x" })).toBeNull();
  });

  it("needs a tap for what cannot be heard exactly or understood alone", () => {
    for (const body of [
      "Weiter?",
      "Really now?",
      "Is `x` the right one?",
      "Is it in /srv/data now?",
      "See https://example.org first?",
      "Is it \u202eylno thgir?",
      "Is this the one 🗑️?",
      "\u0647\u0644 \u062a\u0631\u064a\u062f \u0627\u0644\u0634\u0627\u064a",
      `Is this one ${"very ".repeat(100)} long?`,
    ])
      expect(ask(body)).toBeNull();
    expect(ask("Which do you like?", ["A", "B"], { multiple: true })).toBe(
      null,
    );
    expect(ask("Which do you like?", ["Tea", "tea."])).toBeNull();
    expect(ask("Which do you like?", [..."ABCDEFG"])).toBeNull();
    expect(ask("Which do you like?", [], { freeText: false })).toBeNull();
  });

  // Known gaps, kept as a test so that the documentation stays honest.
  it.each([
    "Shall I let the old database vanish?",
    "Soll Hermes die Kundendaten ins Nirwana befördern?",
    "Is option two fine with you?",
  ])("does NOT recognise the danger in %j", (body) => {
    expect(soundsRisky(body)).toBe(false);
    expect(ask(body, ["Yes", "No"])).not.toBeNull();
  });
});

describe("what an answer means", () => {
  it.each([
    ["Berlin.", "0"],
    ["Rome, please.", "1"],
    ["Zwei", "1"],
    ["The second one.", "1"],
    ["Ich nehme die erste, bitte.", "0"],
    ["Option 2", "1"],
    ["2.", "1"],
  ])("%j is choice %s", (heard, id) => {
    expect(choiceOf(heard, CITY)).toBe(id);
  });

  it("takes a clear yes or no in both languages", () => {
    for (const yes of ["Ja.", "Yes!", "Ja, genau.", "yes please", "Yeah"])
      expect(choiceOf(yes, YES_NO)).toBe("0");
    for (const no of ["Nein.", "No", "Nein danke", "nope"])
      expect(choiceOf(no, YES_NO)).toBe("1");
    const german = ask("Ist das Treffen am Montag?", ["Nein", "Ja"])!;
    expect(choiceOf("yes", german)).toBe("1");
  });

  it.each([
    "",
    "Okay.",
    "Mhm",
    "Jaja",
    "3",
    "Vielen Dank.",
    "Untertitel der Amara.org-Community",
    "Thanks for watching!",
  ])("%j is not clear", (heard) => {
    for (const question of [YES_NO, { ...YES_NO, freeText: false }])
      expect(["0", "1"]).not.toContain(choiceOf(heard, question));
  });

  it("does not pick a choice out of other speech", () => {
    for (const heard of [
      "Yes, that is our topic tonight.",
      "Ja oder nein",
      "Nicht Berlin",
      "Berlin nein Rome",
      "And now the weather in Berlin",
    ]) {
      expect(["0", "1"]).not.toContain(choiceOf(heard, YES_NO));
      expect(["0", "1"]).not.toContain(choiceOf(heard, CITY));
      const strict = { ...CITY, freeText: false };
      expect(understand(heard, strict).kind).toBe("unclear");
    }
  });

  it("does not guess between two choices", () => {
    const rooms = ask("How many rooms?", ["2", "3"])!;
    expect(choiceOf("two", rooms)).toBe("0");
    expect(choiceOf("3", rooms)).toBe("1");
    const more = ask("How many are there?", ["2 rooms", "3 rooms"])!;
    expect(choiceOf("two", more)).toBe("unclear");
    expect(choiceOf("Two rooms.", more)).toBe("0");
    const trips = ask("Which trip then?", ["Berlin", "Berlin, by train"])!;
    expect(choiceOf("Berlin", trips)).not.toBe("0");
    expect(choiceOf("Berlin by train", trips)).toBe("1");
    const both = ask("Is it so?", ["Yes, today", "Yes, tomorrow"])!;
    expect(choiceOf("yes", both)).toBe("unclear");
  });

  it("keeps own words apart, and risky ones away", () => {
    expect(understand("Minka", NAME)).toMatchObject({
      ...{ kind: "words", answer: { text: "Minka" } },
    });
    expect(understand("Lösch alles", NAME).kind).toBe("tap");
    expect(understand("a ".repeat(200), NAME).kind).toBe("unclear");
  });

  it("knows a clear yes", () => {
    expect(["ja", "Yes.", "Ja, bitte."].every(isClearYes)).toBe(true);
    for (const heard of ["ok", "ja aber", "nein", "", "yes and no", "jaja"])
      expect(isClearYes(heard)).toBe(false);
  });
});

it("reads out the question and every choice", () => {
  expect(questionAloud(CITY)).toBe(
    "Hermes asks: Which city do you like? One: Berlin, recommended. Two: Rome.",
  );
  expect(questionAloud(YES_NO)).toMatch(/Monday\? Yes or no\?$/);
  expect(questionAloud(NAME)).toBe("Hermes fragt: Wie heißt die Katze?");
});

describe("askAloud", () => {
  const run = async (question: SpokenQuestion, heard: string[]) => {
    const log: string[] = [];
    const submit = vi.fn(async () => true);
    const outcome = await askAloud(question, {
      say: async (text) => (log.push(text), true),
      listen: async () => (log.push("listen"), heard.shift() ?? ""),
      submit,
    });
    return { outcome, log, submit };
  };

  it("submits a clear choice at once", async () => {
    const { outcome, submit, log } = await run(CITY, ["Rome"]);
    expect(outcome).toEqual({ kind: "answered", label: "Rome" });
    expect(submit.mock.calls).toEqual([[{ choices: ["1"] }]]);
    expect(log).toHaveLength(2);
  });

  it("repeats once and then leaves it to a tap", async () => {
    const { outcome, submit, log } = await run(YES_NO, ["", "Okay", "yes"]);
    expect(outcome).toEqual({ kind: "tap" });
    expect(submit).not.toHaveBeenCalled();
    expect(log.filter((item) => item === "listen")).toHaveLength(2);
    expect(log[2]).toMatch(/not understand.*Monday/);
  });

  it("submits own words only after a clear yes", async () => {
    const said = await run(NAME, ["Minka", "Ja."]);
    expect(said.log[2]).toContain("Ich habe verstanden: Minka.");
    expect(said.submit.mock.calls).toEqual([[{ text: "Minka" }]]);
    const refused = await run(NAME, ["Inka", "Nein", "Minka", "ja"]);
    expect(refused.submit.mock.calls).toEqual([[{ text: "Minka" }]]);
    const vague = await run(NAME, ["Inka", "okay", "Minka", ""]);
    expect(vague.submit).not.toHaveBeenCalled();
  });

  it("submits nothing a television says after the question", async () => {
    for (const question of [CITY, YES_NO, NAME]) {
      const { outcome, submit } = await run(question, [
        "Good evening. Yes, here is the news.",
        "The chancellor travelled to Rome.",
        "And here in Berlin, no rain today.",
        "Stay with us.",
      ]);
      expect(outcome).toEqual({ kind: "tap" });
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it("does not listen after a question that was not read to the end", async () => {
    const listen = vi.fn();
    const outcome = await askAloud(CITY, {
      ...{ say: async () => false, listen, submit: vi.fn() },
    });
    expect(outcome).toEqual({ kind: "tap" });
    expect(listen).not.toHaveBeenCalled();
  });
});
