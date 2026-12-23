const hints = {
  de: ["Code im Chat.", "Tabelle im Chat."],
  en: ["Code in chat.", "Table in chat."],
  nl: ["Code in de chat.", "Tabel in de chat."],
  ar: ["الرمز في المحادثة.", "الجدول في المحادثة."],
};
export type Language = keyof typeof hints;

const set = (words: string) => new Set(words.split(" "));
// Frequent words that the other two languages do not share, where possible.
const common = {
  de: set(
    "hallo der die das den dem des und oder ich du er wir ihr ist sind nicht ein eine einen einem einer auf im mit für von zu zum zur bei nach aus auch noch nur schon aber wenn dass weil wie wird werden wurde habe haben hat kann können soll jetzt alles kein keine mein dein dir mich dich sich es gibt geht danke bitte gern ja nein fertig gut guten morgen heute sie uns alle wurden läuft tabelle",
  ),
  en: set(
    "the a and or of to is are were be been it this that these you i we they for with not on at from have has do does can would your my there now no yes but if hello hi thanks done what how as by all good table",
  ),
  nl: set(
    "hallo de het een van en ik je jij is niet dat voor met naar zijn wordt deze dit maar ook nog wel geen mijn heb hebt heeft hebben bedankt goedemorgen graag klaar tabel",
  ),
};

/** The language to read this reply in; the phone's own when the text has no clue. */
export function replyLanguage(text: string): Language {
  const arabic = text.match(/\p{Script=Arabic}/gu)?.length ?? 0;
  if (arabic > (text.match(/\p{Script=Latin}/gu)?.length ?? 0)) return "ar";
  const score = { de: 0, en: 0, nl: 0 };
  for (const word of text.toLowerCase().match(/\p{L}+/gu) ?? []) {
    if (common.de.has(word)) score.de++;
    else if (/[äöüß]|.{3}(?:ung|ungen|keit|heit|lich|schaft)$/.test(word))
      score.de++;
    if (common.en.has(word)) score.en++;
    if (common.nl.has(word)) score.nl++;
  }
  const best = Math.max(score.de, score.en, score.nl);
  if (!best) {
    const own = globalThis.navigator?.language?.slice(0, 2);
    return own === "de" || own === "nl" ? own : "en";
  }
  // German first: an English voice must not read German.
  return score.de === best ? "de" : score.en === best ? "en" : "nl";
}

// Private characters that stand for a block until the language is known.
const CODE = "\ue001";
const TABLE = "\ue002";
/** Where a sentence has to end, even without a full stop. */
const BREAK = "\ue003";
const TABLE_RULE = /^[\s>]*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const PATH =
  /(?<![\w/.~-])(?:~|\.{1,2})?(?:\/[\w.@+-]+){2,}|(?<![\w/.~-])[\w.@+-]+(?:\/[\w.@+-]+)+\.[a-z]{1,4}\b/gi;

/** Leave out code, tables and tool logs, and mark where blocks end. */
function readableLines(text: string): string {
  const out: string[] = [];
  let fence = "";
  let table = false;
  for (const line of text.split("\n")) {
    if (fence) {
      if (line.replace(/[\s>]/g, "").startsWith(fence)) fence = "";
      continue;
    }
    const open = /^[\s>]*(?:[-*+]\s+)?(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1];
    if (open) {
      fence = open;
      out.push(BREAK + CODE + BREAK);
      continue;
    }
    if (table && line.includes("|")) continue;
    table = TABLE_RULE.test(line) || /^\s*\|.*\|\s*$/.test(line);
    if (table) {
      // The rule comes after a header that may have no outer pipes.
      if (TABLE_RULE.test(line) && out.at(-1)?.includes("|")) out.pop();
      out.push(BREAK + TABLE + BREAK);
      continue;
    }
    if (/^\s*\[(?:tool|debug|trace)\]/i.test(line)) continue;
    const plain = line.replace(/^[\s>]+/, "");
    if (!plain || /^([-*_])(?:\s*\1){2,}\s*$/.test(plain)) {
      out.push(BREAK);
    } else if (/^#{1,6}\s/.test(plain)) {
      out.push(BREAK + plain.replace(/^#+\s+|\s+#+\s*$/g, "") + BREAK);
    } else if (/^(?:[-*+•]|\d+[.)])\s/.test(plain)) {
      out.push(BREAK + plain.replace(/^[-*+•]\s+(?:\[[ x]\]\s+)?/i, ""));
    } else out.push(plain);
  }
  return out.join("\n");
}

/** What a voice should say of a Markdown reply; empty when nothing is left. */
export function speakableText(markdown: string): string {
  const prose = readableLines(
    markdown
      .replace(/\r\n?/g, "\n")
      .replace(/[\ue001-\ue003]/g, "")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(
        /<(tool_call|tool_result|think)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
        " ",
      ),
  )
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(
      /(?:\b(?:https?|wss?|file|hermex-file):\/\/|\bwww\.)[^\s<>)\]]*[^\s<>)\].,;:!?]/gi,
      " ",
    )
    .replace(/<\/?[a-z][^<>\n]*>/gi, " ")
    .replace(PATH, (path) => path.split("/").pop()!)
    .replace(/(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}])/gu, " ")
    .replace(/[*`_~]/g, "")
    .replace(
      /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|\u20e3|[\u2190-\u21ff]/gu,
      " ",
    );
  const [code, table] = hints[replyLanguage(prose)];
  return prose
    .replaceAll(CODE, code!)
    .replaceAll(TABLE, table!)
    .replace(/[\s\ue003]*\ue003[\s\ue003]*/g, BREAK)
    .replace(/^\ue003|\ue003$/g, "")
    .replace(/([.!?:;,…؟،]?)\ue003/g, (_, end: string) => `${end || "."} `)
    .replace(/\s+/g, " ")
    .replace(/ (?=[.,;:!?](?:\s|$))/g, "")
    .trim();
}
