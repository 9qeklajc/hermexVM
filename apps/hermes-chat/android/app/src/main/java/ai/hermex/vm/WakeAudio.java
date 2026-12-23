package ai.hermex.vm;

import java.util.Arrays;

/**
 * What of the microphone's audio is kept. Before the name that is a fraction of
 * a second in memory, overwritten all the time. Only what follows the name can
 * be taken out.
 */
final class WakeAudio {
    /** From the name being recognised back to about its end; never before its start. */
    static final int KEPT_STEPS = 4;

    private final short[] kept = new short[KEPT_STEPS * WakeDetector.STEP];
    private short[] question = new short[0];
    private int length;
    private boolean heard;

    void accept(short[] samples) {
        if (heard) {
            append(samples);
            return;
        }
        System.arraycopy(kept, samples.length, kept, 0, kept.length - samples.length);
        System.arraycopy(samples, 0, kept, kept.length - samples.length, samples.length);
    }

    /** The last samples ended with the name: the question starts here. */
    void nameHeard() {
        heard = true;
        append(kept);
        Arrays.fill(kept, (short) 0);
    }

    boolean isHeard() { return heard; }

    int seconds() { return length / WakeDetector.RATE; }

    short[] take() { return Arrays.copyOf(question, length); }

    private void append(short[] samples) {
        if (length + samples.length > question.length)
            question = Arrays.copyOf(question, Math.max(length + samples.length, question.length * 2));
        System.arraycopy(samples, 0, question, length, samples.length);
        length += samples.length;
    }

    /** Loudness of a part of the samples, 0 to 1. */
    static double level(short[] samples, int from, int to) {
        double sum = 0;
        for (int i = from; i < to; i++) sum += (double) samples[i] * samples[i];
        return Math.sqrt(sum / (to - from)) / 32768;
    }
}
