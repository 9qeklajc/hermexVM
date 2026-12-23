package ai.hermex.vm;

import static org.junit.Assert.*;

import org.junit.Test;

public class SpeechTextTest {
    private static String[] split(String text, int limit) {
        java.util.ArrayList<String> pieces = new java.util.ArrayList<>();
        for (int start = 0; start < text.length();) {
            int end = SpeechText.pieceEnd(text, start, limit);
            assertTrue(end > start && end - start <= limit);
            pieces.add(text.substring(start, end));
            start = end;
        }
        assertEquals(text, String.join("", pieces));
        return pieces.toArray(new String[0]);
    }

    @Test public void prefersSentencesThenWords() {
        assertArrayEquals(new String[] {"One two. ", "Three four"}, split("One two. Three four", 12));
        assertArrayEquals(new String[] {"alpha ", "beta ", "gamma"}, split("alpha beta gamma", 8));
        assertArrayEquals(new String[] {"short"}, split("short", 100));
    }

    @Test public void splitsWithoutSpacesAndKeepsSurrogatePairs() {
        assertArrayEquals(new String[] {"abcd", "ef"}, split("abcdef", 4));
        assertArrayEquals(new String[] {"abc", "\ud83e\uddeade"}, split("abc\ud83e\uddeade", 4));
    }
}
