import type { HermesChannelAnswer } from "@contexcgi/protocol";
import { replyLanguage } from "./speechText";
import type { TalkLanguage } from "./talk";

/** A question of Hermes that may be answered by voice. */
export type SpokenQuestion = {
  /** The answer goes to this request and no other. */
  id: string;
  text: string;
  choices: { id: string; label: string }[];
  /** The user's own words are accepted too. */
  freeText: boolean;
  language: TalkLanguage;
};

/** What Hermes waits for: a question to read aloud, or anything else. */
export type OpenRequest = SpokenQuestion | "tap" | null;

/** Longer ones are hard to follow by ear. */
const MAX_QUESTION = 400;
const MAX_LABEL = 120;
const MAX_CHOICES = 6;
const MAX_OWN_WORDS = 300;

/** Only what a voice says exactly as it stands: no code, path, link or sign. */
const PLAIN = /^[\p{Script=Latin}\p{M}\p{N}\s.,;:!?'"„“”‚‘’«»()–—…%&+-]+$/u;

/** One spelling for umlauts, so that "löschen" and "loeschen" are the same. */
const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/([aou])e/g, "$1")
    .replace(/ß/g, "ss");

const pattern = (before: string, after: string, lines: string) =>
  new RegExp(
    `${before}(?:${lines
      .trim()
      .split(/\s+/)
      .map((stem) => fold(stem).replaceAll("_", " "))
      .join("|")})${after}`,
    "u",
  );

/**
 * Stems of actions that need a tap, German and English. The list is meant to
 * stop too much: a harmless question that contains one only needs a tap. It
 * cannot stop a dangerous question that uses none of them; docs/agent-channel.md
 * says what gets through.
 */
const RISKY = [
  pattern(
    "",
    "",
    `
    lösch entfern vernicht zerstör überschreib verwerf verworf wegwerf weggeworf bereinig aufräum aufgeräum ausräum leeren
    zurücksetz zurückroll zurückgesetz formatier delet remov destroy destruct erase overwrit discard purge truncat revert
    rollback cleanup herunterfahr abschalt ausschalt schalt neustart install terminat beend abbrech abgebroch papierkorb
    veröffentlich publish publiz öffentlich public freigab freigeb freizugeb deploy ausliefer ausroll rollout releas
    produkti launch zusammenführ merg push commit rebase force pull_request
    schick versend versand gesendet absend weiterleit forward mail upload hochlad hochgelad teilen geteilt einlad anruf
    übermittel benachrichtig kontaktier notif contact beauftrag
    zahlung bezahl auszahl überweis kauf bestell abonn buchen gebucht buchung erstatt rechnung spende kosten kostet gebühr
    payment purchas subscri refund invoice transfer donat wallet bitcoin dollar
    berechtig erlaub genehmig zugriff zugang autoris authori permission allow approv privileg access grant sudo admin
    sperr deaktiv aktivier activat disabl enabl vertrau sicherheit securit firewall expos preisgeb
    passwor kennwor passphras credential geheim secret token schlüssel zertifik certific anmeld einlogg login konto account
    ausführ durchführ anwend einspiel migrat aktualisier upgrade update execut umsetz implement befehl command skript script
    fortfahr fortsetz weitermach losleg proceed continu bestätig confirm zustimm zugestimm einverstand akzeptier annehm
    übernehm abnehm verändert geändert ersetz replac wechsel verschieb umbenenn renam unterschreib unterzeichn kündig storn
    einreich submit irreversib unwiderruf endgültig dauerhaft permanent always forever
    `,
  ),
  // Beginnings of words.
  pattern(
    "(?<!\\p{L})",
    "",
    `
    drop kill wip reset clean stopp restart reboot nuke trash throw schmeiß verlier format undo rückgängig
    ship post tweet announc share sharing invit send sent pay paid buy bought order book spend sell sold cost price preis
    verkauf modif agree accept sign inform cancel
    `,
  ),
  // Whole words.
  pattern(
    "(?<!\\p{L})",
    "(?!\\p{L})",
    `
    stop clear clears cleared shut empty rid lose lost rm mv dd leer leere räume räumen räumt herunter runter
    zurück weg los live online prod production immer für_immer roll reply tell bescheid sende
    zahle zahlen zahlt abo trade euro euros eur usd sats
    key keys pin tan otp 2fa ssh api root rechte privat private block ban trust unlock open
    run runs running apply start starte starten started begin change switch move edit
    do_it do_that do_this do_so go_on go_ahead go_live
    mach mache machen macht tu tue tun erledige erledigen stelle stellen führe führen
    ok okay sure sicher weiter bereit ready passt alright recht richtig_so
    `,
  ),
  // Folding would make it the same as "andere".
  /(?<!\p{L})(?:ver|ab|um)?(?:ä|ae)nder/iu,
];

/** Whether these words name something that only a tap may authorise. */
export const soundsRisky = (text: string) => {
  const folded = fold(text).replace(/\s+/g, " ");
  return RISKY.some((risky) => risky.test(folded) || risky.test(text));
};

const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
/** Only the words, for comparing. */
const bare = (text: string) =>
  words(text.normalize("NFKC").toLowerCase()).join(" ");

const RECOMMENDED = /\s*\((?:recommended|empfohlen)\)\s*$/i;

/**
 * The question if it may be answered by voice, else null. Everything the card
 * shows has to be harmless and has to be heard exactly as it is shown.
 */
export function spokenQuestion({
  id,
  body,
  title,
  description,
  choices,
  multiple,
  freeText,
}: {
  id: string;
  body: string;
  title?: string;
  description?: string;
  choices: { id: string; label: string }[];
  multiple?: boolean;
  freeText?: boolean;
}): SpokenQuestion | null {
  const text = body.replaceAll("**", "").trim();
  const labels = choices.map(({ label }) => label);
  const all = [title ?? "", description ?? "", text, ...labels].filter(Boolean);
  const language = replyLanguage(all.join(" "));
  if (
    multiple ||
    title ||
    description ||
    (language !== "de" && language !== "en") ||
    // "Weiter?" or "Really?" refers to something that is not read out.
    words(text).length < 3 ||
    text.length > MAX_QUESTION ||
    labels.length > MAX_CHOICES ||
    (!labels.length && !freeText) ||
    labels.some((label) => label.length > MAX_LABEL || !bare(label)) ||
    new Set(labels.map((label) => bare(label.replace(RECOMMENDED, "")))).size <
      labels.length ||
    all.some((part) => !PLAIN.test(part) || soundsRisky(part))
  )
    return null;
  return { id, text, choices, freeText: Boolean(freeText), language };
}

const YES =
  /^(?:ja|jawohl|yes|yeah|yep)(?: (?:bitte|gerne|genau|klar|please|exactly))?$/;
const NO = /^(?:nein|nee|nö|no|nope)(?: (?:danke|bitte|thanks|thank you))?$/;

/** A yes that cannot be anything else; not "okay", "mhm" or half a sentence. */
export const isClearYes = (heard: string) => YES.test(bare(heard));

const ORDINALS = [
  "1 eins erste ersten erstes one first",
  "2 zwei zwo zweite zweiten zweites two second",
  "3 drei dritte dritten drittes three third",
  "4 vier vierte vierten viertes four fourth",
  "5 fünf fünfte fünften fünftes five fifth",
  "6 sechs sechste sechsten sechstes six sixth",
].map((line) => line.split(" "));
/** The words with every number as a digit, so that "two rooms" is "2 rooms". */
const digits = (said: string) =>
  said
    .split(" ")
    .map((word) => ORDINALS.find((line) => line.includes(word))?.[0] ?? word)
    .join(" ");
const POLITE =
  /^(?:äh|ähm|also|bitte|ich nehme|nimm|i take|i ll take|uh|um|well|please)\s+|\s+(?:bitte|danke|please|thanks)$/;
const COUNTING =
  /^(?:die |das |den |der |the )?(?:(?:nummer|option|antwort|number|answer) )?(.+?)(?: option| one)?$/;

/**
 * The one choice these words stand for. The whole utterance has to fit: speech
 * from a television that only contains a choice does not count, and neither do
 * words that fit two choices.
 */
function chosen(heard: string, { choices }: SpokenQuestion) {
  // "Two" may mean the second choice or the one that says "2 rooms".
  const numbered = choices.some(({ label }) => /\d/.test(digits(bare(label))));
  let said = bare(heard);
  for (let short = ""; short !== said;) {
    short = said;
    said = said.replace(POLITE, "");
  }
  const number = COUNTING.exec(said)?.[1] ?? "";
  const fits = choices.filter(({ label }, index) => {
    const full = label.replace(RECOMMENDED, "");
    const name = digits(bare(full));
    // "Berlin" for "Berlin, with a stop in Hanover".
    const head = digits(bare(full.split(/[,;:(–—]/)[0]!));
    return (
      digits(said) === name ||
      (digits(said) === head && head !== "") ||
      (YES.test(said) && YES.test(name)) ||
      (NO.test(said) && NO.test(name)) ||
      (!numbered && ORDINALS[index]?.includes(number))
    );
  });
  return fits.length === 1 ? fits[0] : undefined;
}

/** What Whisper makes of noise or music. */
const INVENTED =
  /untertitel|amara|copyright|abonnier|subscribe|for watching|fürs zuschauen|bis zum nächsten mal|^(?:vielen dank|danke|thank you|thanks|you|bye|tschüss)$/;

export type Understood =
  | { kind: "choice"; answer: HermesChannelAnswer; label: string }
  /** Own words, which count only after they were read back. */
  | { kind: "words"; answer: HermesChannelAnswer; label: string }
  /** The words name something that only a tap may authorise. */
  | { kind: "tap" }
  | { kind: "unclear" };

export function understand(
  heard: string,
  question: SpokenQuestion,
): Understood {
  const text = heard.trim();
  const choice = chosen(text, question);
  if (choice)
    return {
      kind: "choice",
      answer: { choices: [choice.id] },
      label: choice.label.replace(RECOMMENDED, ""),
    };
  const said = bare(text);
  if (
    !question.freeText ||
    !said ||
    text.length > MAX_OWN_WORDS ||
    INVENTED.test(said) ||
    // A yes, a no or a number that fits no choice or several is no answer.
    (question.choices.length > 0 &&
      (YES.test(said) ||
        NO.test(said) ||
        ORDINALS.some((line) => line.includes(said))))
  )
    return { kind: "unclear" };
  if (!PLAIN.test(text) || soundsRisky(text)) return { kind: "tap" };
  return { kind: "words", answer: { text }, label: text };
}

const NUMBERS = {
  de: ["Eins", "Zwei", "Drei", "Vier", "Fünf", "Sechs"],
  en: ["One", "Two", "Three", "Four", "Five", "Six"],
};
const SAY = {
  de: {
    question: "Hermes fragt:",
    yesNo: "Ja oder nein?",
    recommended: "empfohlen",
    again: "Das habe ich nicht eindeutig verstanden.",
    check: (words: string) =>
      `Ich habe verstanden: ${words}. Soll ich das so antworten? Ja oder nein?`,
    done: (label: string) => `Beantwortet: ${label}.`,
    gone: "Die Frage ist nicht mehr offen. Ich habe nichts geantwortet.",
  },
  en: {
    question: "Hermes asks:",
    yesNo: "Yes or no?",
    recommended: "recommended",
    again: "I did not understand that clearly.",
    check: (words: string) =>
      `I understood: ${words}. Shall I answer that? Yes or no?`,
    done: (label: string) => `Answered: ${label}.`,
    gone: "The question is no longer open. I did not answer it.",
  },
};
/** A choice as the panel shows it, in the language of the question. */
export const labelShown = (label: string, language: TalkLanguage) =>
  label.replace(RECOMMENDED, ` (${SAY[language].recommended})`);
export const sayings = (language: TalkLanguage) => SAY[language];

const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** The question with all its choices, as it is read out. */
export function questionAloud({ text, choices, language }: SpokenQuestion) {
  const say = SAY[language];
  const names = choices.map(({ label }) => bare(label));
  const yesNo =
    names.length === 2 &&
    names.some((name) => YES.test(name)) &&
    names.some((name) => NO.test(name));
  return [
    say.question,
    sentence(text),
    ...(yesNo
      ? [say.yesNo]
      : choices.map(({ label }, index) =>
          sentence(
            `${NUMBERS[language][index]}: ${label.replace(RECOMMENDED, `, ${say.recommended}`)}`,
          ),
        )),
  ].join(" ");
}

export type SpokenOutcome =
  | { kind: "answered"; label: string }
  /** Hermes no longer waits for it; nothing was submitted, or it came late. */
  | { kind: "gone" }
  | { kind: "tap" };

/**
 * Ask once, and once more if the answer is not clear. `listen` starts a new
 * recording each time and only after `say` has read the text to its end, so no
 * earlier recording can ever be the answer.
 */
export async function askAloud(
  question: SpokenQuestion,
  io: {
    /** False if the text was not heard completely. */
    say: (text: string) => Promise<boolean>;
    /** The recognised words; empty if nobody spoke. */
    listen: () => Promise<string>;
    /** False if the request was no longer open. */
    submit: (answer: HermesChannelAnswer) => Promise<boolean>;
  },
): Promise<SpokenOutcome> {
  const say = SAY[question.language];
  for (const before of ["", `${say.again} `]) {
    if (!(await io.say(before + questionAloud(question))))
      return { kind: "tap" };
    const understood = understand(await io.listen(), question);
    if (understood.kind === "tap") return understood;
    if (understood.kind === "unclear") continue;
    if (understood.kind === "words") {
      if (!(await io.say(say.check(understood.label)))) return { kind: "tap" };
      if (!isClearYes(await io.listen())) continue;
    }
    const { answer, label } = understood;
    return (await io.submit(answer))
      ? { kind: "answered", label }
      : { kind: "gone" };
  }
  return { kind: "tap" };
}
