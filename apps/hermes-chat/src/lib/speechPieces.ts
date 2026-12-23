/** A part of a reply that is spoken in one go. */
export type SpeechPiece = {
  text: string;
  /** False when the sentence goes on in the next piece. */
  ends: boolean;
};

/** Shorter sentences are spoken together with the next one. */
const SHORT = 15;
/** A longer first sentence is cut at a clause, for a quick start. */
const FIRST = 60;
const CLAUSE = 40;
/** Long pieces take long to arrive; the limit of the bridge is 400. */
const SECOND_MAX = 120;
const MAX = 160;

const ABBREVIATIONS = new Set(
  (
    "bzw ca dr prof nr usw etc evtl ggf inkl exkl zzgl max min str hr fr mio mrd tel vgl abs bspw sog geb gem " +
    "jan feb apr jun jul aug sep sept okt nov dez " +
    "mr mrs ms jr sr vs inc ltd corp approx dept est oct dec"
  ).split(" "),
);

/** Whether the full stop at the end of `before` ends a sentence. */
function isFullStop(before: string, after: string): boolean {
  // "z. B.", "d. h.", "J. Smith"; "14. Dezember"; "sagte er ... und".
  if (/(?:^|[^\p{L}\p{N}])\p{L}\.$|\p{N}\.$/u.test(before)) return false;
  if (/^\p{Ll}/u.test(after)) return false;
  const word = /(\p{L}+)\.$/u.exec(before)?.[1];
  return !word || !ABBREVIATIONS.has(word.toLowerCase());
}

/** Sentences; an end mark counts only before a space, so addresses stay whole. */
function sentences(text: string): string[] {
  const found: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/([.!?…؟]+)["'“”»«’)\]]*\s+/gu)) {
    const end = match.index + match[0].length;
    const marked = text.slice(start, match.index + match[1]!.length);
    if (match[1] === "." && !isFullStop(marked, text.slice(end))) continue;
    found.push(text.slice(start, end).trim());
    start = end;
  }
  const rest = text.slice(start).trim();
  return rest ? [...found, rest] : found;
}

/** Where to cut a sentence: after a clause of `from` to `max` characters. */
function clauseEnd(text: string, from: number, max: number): number | null {
  for (const { index } of text.matchAll(/[,;:](?=\s)|\s[–—-](?=\s)/g)) {
    const end = index + text.slice(index).search(/\s(?![–—-]\s)/);
    if (end > max) break;
    if (end >= from && text.length - end >= SHORT) return end;
  }
  return null;
}

/** Only for a sentence without any clause: between two words. */
function wordEnd(text: string, max: number): number {
  for (let at = max; at > max / 2; at--)
    if (/\s/.test(text[at]!) && !/\d\s\d/.test(text.slice(at - 1, at + 2)))
      return at;
  // Not between the two halves of one character.
  return /[\ud800-\udbff]/.test(text[max - 1]!) ? max - 1 : max;
}

/** Cut a reply so that the first piece is short and none is long. */
export function speechPieces(text: string): SpeechPiece[] {
  const pieces: SpeechPiece[] = [];
  let short = "";
  const add = (whole: string) => {
    let rest = whole;
    for (;;) {
      const first = !pieces.length;
      const max = first || pieces.length === 1 ? SECOND_MAX : MAX;
      if (rest.length <= (first ? FIRST : max)) break;
      let end = clauseEnd(rest, CLAUSE, max);
      if (!end && rest.length <= max) break;
      end ??= wordEnd(rest, max);
      pieces.push({ text: rest.slice(0, end).trim(), ends: false });
      rest = rest.slice(end).trim();
    }
    pieces.push({ text: rest, ends: true });
  };
  for (const sentence of sentences(text)) {
    short = short ? `${short} ${sentence}` : sentence;
    if (short.length < SHORT) continue;
    add(short);
    short = "";
  }
  if (short) add(short);
  return pieces;
}
