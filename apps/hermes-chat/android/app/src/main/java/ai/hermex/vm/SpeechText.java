package ai.hermex.vm;

/** Splits text that is longer than one utterance may be. */
final class SpeechText {
    private SpeechText() {}

    /** End of the piece from start: after a sentence if possible, else a word. */
    static int pieceEnd(String text, int start, int limit) {
        int max = Math.min(start + limit, text.length());
        if (max == text.length()) return max;
        // Not in the first half, or many short pieces would follow.
        for (int i = max; i > start + limit / 2; i--)
            if (Character.isWhitespace(text.charAt(i - 1)) && i - 2 >= start
                && ".!?\u2026\u061f".indexOf(text.charAt(i - 2)) >= 0) return i;
        for (int i = max; i > start; i--)
            if (Character.isWhitespace(text.charAt(i - 1))) return i;
        return max - start > 1 && Character.isHighSurrogate(text.charAt(max - 1)) ? max - 1 : max;
    }
}
