package ai.hermex.vm;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * One reply in parts: their order, what interrupts them and where to go on. The
 * page hands its parts over ahead, because Android may freeze the page while the
 * screen is off. With a plan the phone's voice can even read what never came.
 * Everything runs on the main thread.
 */
final class ReadingQueue {
    /** So long the page may take for the next part. */
    static final long GAP_MS = 10_000;

    interface Answer { void result(String status); }

    interface Host {
        /** Plays the part from this character; false if nothing may be heard now. */
        boolean start(Part part, int from);
        /** Goes on after pause(), at the latest from the start of the sentence. */
        boolean resume(Part part, int from);
        void pause();
        void silence();
        /** Call dry() after this time; 0 cancels it. */
        void wake(long ms);
        /** Nothing is to be heard for now. */
        void release();
        void changed(String state);
        void place(String id, int at, boolean done);
    }

    /** What is read, so that it can be continued without the page. */
    static final class Plan {
        final String id, text;
        /** Where sentences start, in order; the first one is where reading starts. */
        final int[] cuts;
        final float rate;
        String voice;
        boolean network;

        Plan(String id, String text, int[] cuts, float rate) {
            this.id = id;
            this.text = text;
            this.cuts = cuts;
            this.rate = rate;
        }

        /** The start of the sentence that this character belongs to. */
        int sentence(int at) {
            int start = cuts[0];
            for (int cut : cuts) if (cut <= at) start = cut;
            return start;
        }
    }

    static final class Part {
        /** Sound from the server; without it the phone's voice says the text. */
        byte[] audio;
        String text = "", voice;
        boolean network;
        float rate = 1;
        /** Its place in the text of the plan, or -1. */
        int at = -1, end = -1;
        /** Follows an earlier part. */
        boolean next;
        /** There are no other parts. */
        boolean alone;
        /** Replaces a part that could not be played. */
        boolean again;
        Answer answer = status -> {};
    }

    private final Host host;
    private final ArrayDeque<Part> queue = new ArrayDeque<>();
    /** Came after the phone's voice had taken over; they are heard with it. */
    private final List<Part> late = new ArrayList<>();
    private Plan plan;
    private Part current;
    private boolean open, paused, passing, broken, tookOver;
    /** Where the current sentence starts in the current part. */
    private int sentence;
    /** The end of what was heard. */
    private int heard;

    ReadingQueue(Host host) { this.host = host; }

    /** This reading may go on while the app is not on the screen. */
    boolean isPlanned() { return plan != null; }
    boolean isPaused() { return paused; }

    void open(Plan next) {
        end();
        plan = next;
        open = true;
        heard = next.cuts[0];
        host.place(plan.id, heard, false);
        host.changed("playing");
        host.wake(GAP_MS);
    }

    /** Known a moment later than the plan. */
    void voice(String id, String voice, boolean network) {
        if (plan == null || !plan.id.equals(id)) return;
        plan.voice = voice;
        plan.network = network;
    }

    void add(Part part) {
        // A part of a reading that was ended meanwhile must not be heard any more.
        if (part.at >= 0 ? plan == null : part.next && !open) { part.answer.result("stopped"); return; }
        if (part.at < 0 && !part.next) end();
        if (broken && !part.again) { part.answer.result("error"); return; }
        broken = false;
        if (tookOver) { late.add(part); return; }
        open = true;
        queue.add(part);
        host.wake(0);
        if (current == null && !paused) advance();
    }

    private void advance() {
        current = queue.poll();
        if (current != null) {
            sentence = 0;
            place();
            if (!host.start(current, 0)) refused();
        } else if (plan != null && heard >= plan.text.length()) complete();
        else host.wake(GAP_MS);
    }

    private void place() {
        if (plan != null && current.at >= 0) host.place(plan.id, plan.sentence(current.at + sentence), false);
    }

    /** Sentence by sentence if they are known, so that each can be continued. */
    int pieceEnd(Part part, int start, int limit) {
        int end = SpeechText.pieceEnd(part.text, start, limit);
        if (plan != null && part.at >= 0) for (int cut : plan.cuts)
            if (cut - part.at > start) return Math.min(end, cut - part.at);
        return end;
    }

    /** The phone's voice has come to this character of the current part. */
    void reached(int at) {
        if (current == null) return;
        sentence = at;
        place();
    }

    /** The current part is over: "done" or "error". */
    void finished(String status) {
        Part part = current;
        if (part == null) return;
        current = null;
        boolean done = status.equals("done");
        if (done && part.end >= 0) heard = part.end;
        if (tookOver) { if (done) complete(); else end(); return; }
        part.answer.result(status);
        if (part.alone) { if (done) complete(); else close(); return; }
        if (done) { advance(); return; }
        // What follows would leave a gap; the page decides how to go on.
        broken = true;
        answer(queue, "error");
        host.wake(GAP_MS);
    }

    /** The page is late. Is it frozen, or is the connection gone? */
    void dry() {
        if (!open || paused || current != null) return;
        if (plan == null) { host.release(); return; }
        if (plan.voice == null) { end(); return; }
        Part rest = new Part();
        rest.at = plan.sentence(heard + 1);
        rest.end = plan.text.length();
        rest.text = plan.text.substring(rest.at);
        rest.voice = plan.voice;
        rest.network = plan.network;
        rest.rate = plan.rate;
        tookOver = true;
        broken = false;
        queue.add(rest);
        advance();
    }

    /** `pass` is true for a call or an alarm: afterwards it goes on by itself. */
    void pause(boolean pass) {
        if (plan == null) { end(); return; }
        if (paused) { passing &= pass; return; }
        paused = true;
        passing = pass;
        host.wake(0);
        if (current != null) host.pause();
        host.changed("paused");
    }

    void resume() {
        if (!paused) return;
        paused = passing = false;
        if (current == null) advance();
        else if (!host.resume(current, sentence)) refused();
        if (open && !paused) host.changed("playing");
    }

    /** The call or the alarm is over. */
    void passed() { if (paused && passing) resume(); }

    /** During a phone call, for example. */
    private void refused() {
        if (plan == null) { end(); return; }
        paused = true;
        passing = false;
        host.changed("paused");
    }

    /** Silence now; a later part does not start. */
    void end() {
        Part part = current;
        current = null;
        if (part != null) {
            host.silence();
            part.answer.result("stopped");
        }
        answer(queue, "stopped");
        close();
    }

    private void complete() {
        if (plan != null) host.place(plan.id, plan.text.length(), true);
        answer(late, "done");
        close();
    }

    private void close() {
        boolean told = plan != null;
        answer(late, "stopped");
        plan = null;
        open = paused = passing = broken = tookOver = false;
        host.wake(0);
        host.release();
        if (told) host.changed("ended");
    }

    private static void answer(java.util.Collection<Part> parts, String status) {
        List<Part> all = new ArrayList<>(parts);
        parts.clear();
        for (Part part : all) part.answer.result(status);
    }
}
