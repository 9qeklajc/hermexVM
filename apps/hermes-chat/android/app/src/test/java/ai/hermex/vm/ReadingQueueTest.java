package ai.hermex.vm;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

public class ReadingQueueTest {
    private static final String TEXT = "One is here. Two is here. Three is here.";
    private static final int[] CUTS = {0, 13, 26};

    /** What the host was asked for, and what the page was told. */
    private final List<String> log = new ArrayList<>();
    private final List<String> told = new ArrayList<>();
    private boolean refuse;
    private long wake;
    private String place = "", state = "";

    private final ReadingQueue queue = new ReadingQueue(new ReadingQueue.Host() {
        @Override public boolean start(ReadingQueue.Part part, int from) {
            if (refuse) return false;
            log.add((part.audio != null ? "sound " : "voice ") + part.text.substring(from));
            return true;
        }
        @Override public boolean resume(ReadingQueue.Part part, int from) {
            if (refuse) return false;
            log.add("resume " + part.text.substring(from));
            return true;
        }
        @Override public void pause() { log.add("pause"); }
        @Override public void silence() { log.add("silence"); }
        @Override public void wake(long ms) { wake = ms; }
        @Override public void release() { log.add("release"); }
        @Override public void changed(String now) { state = now; }
        @Override public void place(String id, int at, boolean done) { place = id + "@" + at + (done ? " done" : ""); }
    });

    private void open() {
        queue.open(new ReadingQueue.Plan("r", TEXT, CUTS, 1));
        log.clear();
    }

    private ReadingQueue.Part part(int number) {
        ReadingQueue.Part part = new ReadingQueue.Part();
        part.at = CUTS[number];
        part.end = number == 2 ? TEXT.length() : CUTS[number + 1] - 1;
        part.text = TEXT.substring(part.at, part.end);
        part.audio = new byte[1];
        part.next = number > 0;
        part.answer = status -> told.add(number + " " + status);
        return part;
    }

    private ReadingQueue.Part loose(boolean next, boolean alone) {
        ReadingQueue.Part part = new ReadingQueue.Part();
        part.text = "loose";
        part.next = next;
        part.alone = alone;
        part.answer = status -> told.add(status);
        return part;
    }

    private void all() { open(); for (int i = 0; i < 3; i++) queue.add(part(i)); }

    @Test public void readsPartsThatWereHandedOverAheadWithoutThePage() {
        all();
        assertEquals(List.of("sound One is here."), log);
        queue.finished("done");
        assertEquals("r@13", place);
        queue.finished("done");
        queue.finished("done");
        assertEquals(List.of("sound One is here.", "sound Two is here.", "sound Three is here.", "release"), log);
        assertEquals(List.of("0 done", "1 done", "2 done"), told);
        assertEquals("r@40 done", place);
        assertEquals("ended", state);
        assertFalse(queue.isPlanned());
    }

    @Test public void goesOnByItselfAfterACallButNotAfterAnotherPlayer() {
        all();
        queue.pause(true);
        assertEquals("paused", state);
        queue.passed();
        assertEquals("playing", state);
        assertEquals("resume One is here.", log.get(log.size() - 1));
        queue.pause(false);
        queue.passed();
        assertTrue(queue.isPaused());
        assertTrue(told.isEmpty());
        queue.resume();
        assertFalse(queue.isPaused());
    }

    @Test public void aPauseByTheUserDuringACallStays() {
        all();
        queue.pause(true);
        queue.pause(false);
        queue.passed();
        assertTrue(queue.isPaused());
    }

    @Test public void staysPausedWhileACallDoesNotLetItContinue() {
        all();
        queue.pause(false);
        refuse = true;
        queue.resume();
        assertTrue(queue.isPaused());
        refuse = false;
        queue.resume();
        assertFalse(queue.isPaused());
        assertEquals("playing", state);
    }

    @Test public void stopsFromTheNotificationAndKeepsThePlace() {
        all();
        queue.finished("done");
        queue.end();
        assertEquals("r@13", place);
        assertEquals("ended", state);
        assertEquals(List.of("0 done", "1 stopped", "2 stopped"), told);
        log.clear();
        // What the page still sends belongs to the reading that was stopped.
        queue.add(part(2));
        ReadingQueue.Part first = part(0);
        queue.add(first);
        assertTrue(log.isEmpty());
        assertEquals("0 stopped", told.get(told.size() - 1));
    }

    @Test public void thePhoneReadsWhatThePageDoesNotDeliver() {
        open();
        queue.voice("r", "phone", false);
        queue.add(part(0));
        queue.finished("done");
        assertEquals(ReadingQueue.GAP_MS, wake);
        queue.dry();
        assertEquals("voice Two is here. Three is here.", log.get(log.size() - 1));
        queue.reached(13);
        assertEquals("r@26", place);
        // The page wakes up and sends the rest: it is not read twice.
        queue.add(part(1));
        queue.add(part(2));
        queue.finished("done");
        assertEquals(List.of("0 done", "1 done", "2 done"), told);
        assertEquals("r@40 done", place);
    }

    @Test public void beginsTheSentenceAgainThatWasCut() {
        open();
        queue.voice("r", "phone", false);
        ReadingQueue.Part half = part(0);
        half.end = 6;
        queue.add(half);
        queue.finished("done");
        queue.dry();
        assertEquals("voice " + TEXT, log.get(log.size() - 1));
    }

    @Test public void keepsThePlaceWhenNoVoiceCanTakeOver() {
        open();
        queue.add(part(0));
        queue.finished("done");
        queue.dry();
        assertEquals("ended", state);
        assertEquals("r@0", place);
    }

    @Test public void waitsForAReplacementAfterAPartThatCannotBePlayed() {
        all();
        queue.finished("error");
        assertEquals(List.of("0 error", "1 error", "2 error"), told);
        queue.add(part(2));
        assertEquals("2 error", told.get(3));
        ReadingQueue.Part again = part(1);
        again.audio = null;
        again.again = true;
        queue.add(again);
        assertEquals("voice Two is here.", log.get(log.size() - 1));
        queue.add(part(2));
        queue.finished("done");
        assertEquals("sound Three is here.", log.get(log.size() - 1));
    }

    @Test public void pausesBetweenTwoPartsToo() {
        open();
        queue.add(part(0));
        queue.finished("done");
        queue.pause(false);
        queue.add(part(1));
        queue.dry();
        assertEquals(1, log.size());
        queue.resume();
        assertEquals("sound Two is here.", log.get(log.size() - 1));
    }

    @Test public void continuesTheSentenceOfThePhonesVoice() {
        open();
        ReadingQueue.Part whole = part(0);
        whole.audio = null;
        whole.text = TEXT;
        whole.end = TEXT.length();
        whole.alone = true;
        queue.add(whole);
        assertEquals(13, queue.pieceEnd(whole, 0, 4000));
        assertEquals(26, queue.pieceEnd(whole, 13, 4000));
        assertEquals(TEXT.length(), queue.pieceEnd(whole, 26, 4000));
        queue.reached(13);
        assertEquals("r@13", place);
        queue.pause(true);
        queue.passed();
        assertEquals("resume Two is here. Three is here.", log.get(log.size() - 1));
        queue.finished("done");
        assertEquals(List.of("0 done"), told);
        assertEquals("r@40 done", place);
    }

    @Test public void aPhraseWithoutAPlanEndsWithAnyInterruption() {
        queue.add(loose(false, true));
        queue.pause(true);
        assertEquals(List.of("stopped"), told);
        assertFalse(queue.isPaused());
        queue.passed();
        assertEquals(1, log.stream().filter(line -> line.startsWith("voice")).count());
        queue.add(loose(true, false));
        assertEquals(List.of("stopped", "stopped"), told);
        assertEquals("", state);
    }

    @Test public void aNewReplyReplacesTheOldOne() {
        all();
        queue.add(loose(false, true));
        assertEquals(List.of("0 stopped", "1 stopped", "2 stopped"), told);
        assertEquals("voice loose", log.get(log.size() - 1));
        assertFalse(queue.isPlanned());
    }
}
