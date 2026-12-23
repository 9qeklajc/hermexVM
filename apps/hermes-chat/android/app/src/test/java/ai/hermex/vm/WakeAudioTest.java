package ai.hermex.vm;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import org.junit.Test;

public class WakeAudioTest {
    private static short[] step(int value) {
        short[] samples = new short[WakeDetector.STEP];
        Arrays.fill(samples, (short) value);
        return samples;
    }

    @Test public void onlyKeepsTheEndOfTheNameAndWhatFollows() {
        WakeAudio audio = new WakeAudio();
        for (int i = 1; i <= 50; i++) audio.accept(step(i));
        assertFalse(audio.isHeard());
        assertEquals(0, audio.take().length);
        audio.nameHeard();
        assertTrue(audio.isHeard());
        for (int i = 51; i <= 60; i++) audio.accept(step(i));
        short[] question = audio.take();
        int first = 51 - WakeAudio.KEPT_STEPS;
        assertEquals((61 - first) * WakeDetector.STEP, question.length);
        for (int i = 0; i < question.length; i++) assertEquals(first + i / WakeDetector.STEP, question[i]);
    }

    @Test public void measuresLoudness() {
        assertEquals(0.5, WakeAudio.level(step(16384), 0, 640), 1e-9);
        assertEquals(0, WakeAudio.level(step(0), 0, 640), 0);
    }

    @Test public void writesTheHeaderOfAMonoPacket() {
        // 16 kHz AAC-LC, one channel, 107 bytes with the header.
        assertArrayEquals(new byte[] {(byte) 0xFF, (byte) 0xF1, 0x60, 0x40, 0x0D, 0x7F, (byte) 0xFC},
            AacEncoder.header(100, 16_000));
    }
}
