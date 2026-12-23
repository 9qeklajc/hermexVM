const hints = {
  de: ["Code im Chat.", "Tabelle im Chat."],
  en: ["Code in chat.", "Table in chat."],
  nl: ["Code in de chat.", "Tabel in de chat."],
  ar: ["الرمز في المحادثة.", "الجدول في المحادثة."],
};
export type Language = keyof typeof hints;
export function replyLanguage(text: string): Language {
  if (/\p{Script=Arabic}/u.test(text)) return "ar";
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const score = (dictionary: string) =>
    words.filter((w) => dictionary.split(" ").includes(w)).length;
  const de =
    score(
      "hallo guten morgen tag danke bitte gern ja nein der die das dem den und oder ich ist sind nicht sie du eine ein auf im mit für hier wie geht es dir kann antwort tabelle übersprungen",
    ) + Number(/[äöüß]/i.test(text));
  const nl = score(
    "hallo goedemorgen bedankt graag het een deze niet mijn zijn jij dit met antwoord tabel overgeslagen",
  );
  const en = score(
    "hello thanks the this that is are and you with for here table skipped",
  );
  return nl > de && nl > en ? "nl" : de > 0 && de >= en ? "de" : "en";
}
export function speakableText(markdown: string): string {
  const prose = markdown
    .replace(
      /<(tool_call|tool_result|think)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi,
      " ",
    )
    .replace(/^\s*\[(?:tool|debug|trace)\].*$/gim, " ")
    .replace(/```[\s\S]*?(?:```|$)/g, "\u0001")
    .replace(/(?:^\s*\|[^\n]*\|\s*$(?:\n|$))+/gm, "\u0002")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/(?:https?:\/\/|hermex-file:\/\/|www\.)\S+/gi, " ")
    .replace(/^\s*(?:#{1,6}|>|[-*+])\s+/gm, "")
    .replace(
      /[*`_~]|[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]/gu,
      "",
    );
  const [code, table] = hints[replyLanguage(prose)];
  return prose
    .replaceAll("\u0001", ` ${code} `)
    .replaceAll("\u0002", ` ${table} `)
    .replace(/\s+/g, " ")
    .trim();
}
