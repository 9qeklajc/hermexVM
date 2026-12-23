package ai.hermex.vm;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtException;
import ai.onnxruntime.OrtSession;

import java.nio.FloatBuffer;
import java.util.Collections;

/**
 * Hears the name "Matilde" in 16 kHz audio, entirely on the phone. Two shared
 * networks turn the last 1.7 s into features; a small one trained for this
 * name judges them. See docs/wake-word.md for its training and its limits.
 */
final class WakeDetector implements AutoCloseable {
    static final int RATE = 16_000;
    /** Samples per call, 80 ms. */
    static final int STEP = 1280;

    private static final int OVERLAP = 480;
    private static final int BANDS = 32;
    private static final int FRAMES = 76;
    private static final int NEW_FRAMES = 8;
    private static final int FEATURES = 96;
    private static final int WINDOW = 12;

    private final OrtEnvironment environment = OrtEnvironment.getEnvironment();
    private final OrtSession spectrum, features, name;
    private final float threshold;
    private final float[] audio = new float[OVERLAP + STEP];
    private final float[] frames = new float[FRAMES * BANDS];
    private final float[] window = new float[WINDOW * FEATURES];
    private int steps;
    private boolean before;

    WakeDetector(byte[] spectrumModel, byte[] featureModel, byte[] nameModel, float threshold) throws OrtException {
        this.threshold = threshold;
        try (OrtSession.SessionOptions options = new OrtSession.SessionOptions()) {
            options.setIntraOpNumThreads(1);
            options.setInterOpNumThreads(1);
            spectrum = environment.createSession(spectrumModel, options);
            features = environment.createSession(featureModel, options);
            name = environment.createSession(nameModel, options);
        }
    }

    /** Whether the name was just said. */
    boolean accept(short[] samples) throws OrtException {
        boolean now = score(samples) > threshold;
        boolean heard = now && before;
        before = now;
        return heard;
    }

    /** How sure it is, from 0 to 1, that the name ended just now. */
    float score(short[] samples) throws OrtException {
        System.arraycopy(audio, STEP, audio, 0, OVERLAP);
        for (int i = 0; i < STEP; i++) audio[OVERLAP + i] = samples[i];
        float[] added = run(spectrum, audio, 1, audio.length);
        System.arraycopy(frames, NEW_FRAMES * BANDS, frames, 0, frames.length - NEW_FRAMES * BANDS);
        for (int i = 0; i < NEW_FRAMES * BANDS; i++)
            frames[frames.length - NEW_FRAMES * BANDS + i] = added[i] / 10 + 2;
        float[] feature = run(features, frames, 1, FRAMES, BANDS, 1);
        System.arraycopy(window, FEATURES, window, 0, window.length - FEATURES);
        System.arraycopy(feature, 0, window, window.length - FEATURES, FEATURES);
        // Until all of the window comes from real audio, a result means nothing.
        if (++steps < FRAMES / NEW_FRAMES + 1 + WINDOW) return 0;
        return run(name, window, 1, WINDOW, FEATURES)[0];
    }

    private float[] run(OrtSession session, float[] input, long... shape) throws OrtException {
        String key = session.getInputNames().iterator().next();
        try (OnnxTensor tensor = OnnxTensor.createTensor(environment, FloatBuffer.wrap(input), shape);
             OrtSession.Result result = session.run(Collections.singletonMap(key, tensor))) {
            FloatBuffer values = ((OnnxTensor) result.get(0)).getFloatBuffer();
            float[] output = new float[values.remaining()];
            values.get(output);
            return output;
        }
    }

    @Override public void close() throws OrtException {
        spectrum.close();
        features.close();
        name.close();
    }
}
