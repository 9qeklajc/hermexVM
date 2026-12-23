package ai.hermex.vm;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.content.Context;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.os.Process;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Base64;

import ai.onnxruntime.OrtException;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Waits for the name while the app is on the screen, then records the question.
 * Nothing is written to disk or logged, and nothing said before the name leaves
 * this class.
 */
@CapacitorPlugin(name = "WakeWord", permissions = @Permission(alias = "microphone", strings = Manifest.permission.RECORD_AUDIO))
public class WakePlugin extends Plugin {
    private static final float THRESHOLD = 0.9f;
    /** The app ends a question itself; this is for when it does not answer. */
    private static final int MAX_SECONDS = 75;
    /** So long after the name it is clear whether the question follows at once. */
    private static final int PAUSE_STEPS = 7;
    private static final double QUIET = 0.02;
    /** The quietest moment of the last three seconds is the background. */
    private static final int FLOOR_STEPS = 37;

    private static WakePlugin instance;

    /** Starting and stopping take turns, so two recordings never overlap. */
    private final ExecutorService control = Executors.newSingleThreadExecutor();
    private Listener listener;

    /** Hermes starts to speak: it must not hear itself. Returns at once. */
    static void hush() {
        WakePlugin plugin = instance;
        if (plugin != null) plugin.end("speaking");
    }

    @Override public void load() { instance = this; }

    @PluginMethod public void start(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) begin(call);
        else if (Boolean.TRUE.equals(call.getBoolean("ask", false)))
            requestPermissionForAlias("microphone", call, "asked");
        else call.reject("The microphone is not allowed", "permission");
    }

    @PermissionCallback private void asked(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) begin(call);
        else call.reject("The microphone is not allowed", "permission");
    }

    private void begin(PluginCall call) {
        control.execute(() -> {
            finish();
            String busy = obstacle();
            if (busy != null) { call.reject("Not now", busy); return; }
            try {
                Listener next = new Listener();
                next.start();
                listener = next;
                // The app may have left the screen in the meantime.
                if (obstacle() != null) finish();
                call.resolve();
            } catch (IOException | OrtException | RuntimeException | LinkageError e) {
                call.reject("The microphone is not available", "microphone");
            }
        });
    }

    /** Why the microphone may not be used now, or null. */
    private String obstacle() {
        KeyguardManager lock = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        if (!MainActivity.inForeground() || lock.isKeyguardLocked()) return "background";
        if (SpeechPlugin.isSpeaking()) return "speaking";
        return inCall() ? "call" : null;
    }

    private boolean inCall() {
        AudioManager audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        return audio.getMode() != AudioManager.MODE_NORMAL;
    }

    /** Resolves when the microphone is free. */
    @PluginMethod public void stop(PluginCall call) {
        control.execute(() -> { finish(); call.resolve(); });
    }

    /** Ends the question and returns its audio. */
    @PluginMethod public void take(PluginCall call) {
        control.execute(() -> {
            Listener ended = listener;
            finish();
            if (ended == null || !ended.audio.isHeard()) { call.reject("Nothing was recorded", "nothing"); return; }
            try {
                short[] samples = ended.audio.take();
                call.resolve(new JSObject()
                    .put("contentBase64", Base64.encodeToString(
                        AacEncoder.encode(samples, WakeDetector.RATE), Base64.NO_WRAP))
                    .put("mimeType", "audio/aac")
                    .put("durationMs", samples.length * 1000L / WakeDetector.RATE));
            } catch (IOException e) {
                call.reject("The question could not be saved", "nothing");
            }
        });
    }

    private void finish() {
        Listener ended = listener;
        listener = null;
        if (ended != null) ended.finish();
    }

    private void end(String reason) {
        Listener current = listener;
        if (current != null) current.end(reason);
    }

    @Override protected void handleOnPause() { end("background"); }

    @Override protected void handleOnDestroy() {
        if (instance == this) instance = null;
        end("background");
        control.shutdown();
    }

    private byte[] model(String name) throws IOException {
        try (InputStream input = getContext().getAssets().open("wake/" + name)) {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = input.read(buffer)) != -1;) output.write(buffer, 0, count);
            return output.toByteArray();
        }
    }

    /** Owns the microphone from its start until its thread has ended. */
    private final class Listener extends Thread {
        final WakeAudio audio = new WakeAudio();
        private final WakeDetector detector;
        private final AudioRecord record;
        private volatile String reason;

        @SuppressLint("MissingPermission") Listener() throws IOException, OrtException {
            super("wake-word");
            detector = new WakeDetector(model("melspectrogram.onnx"), model("embedding_model.onnx"),
                model("matilde.onnx"), THRESHOLD);
            int size = AudioRecord.getMinBufferSize(WakeDetector.RATE, AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
            AudioRecord opened = null;
            try {
                opened = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, WakeDetector.RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                    Math.max(size, WakeDetector.RATE * 2));
                if (opened.getState() == AudioRecord.STATE_INITIALIZED) opened.startRecording();
                if (opened.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING)
                    throw new IOException("The microphone is in use");
            } catch (IOException | RuntimeException e) {
                if (opened != null) opened.release();
                detector.close();
                throw e;
            }
            record = opened;
        }

        void end(String why) { if (reason == null) reason = why; }

        /** Stop without a word to the app, and wait until the microphone is free. */
        void finish() {
            end("");
            boolean interrupted = false;
            while (isAlive()) try { join(); } catch (InterruptedException e) { interrupted = true; }
            if (interrupted) Thread.currentThread().interrupt();
        }

        @Override public void run() {
            Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO);
            try {
                listen();
            } catch (OrtException | RuntimeException e) {
                end("microphone");
            } finally {
                record.release();
                try { detector.close(); } catch (OrtException ignored) { /* Nothing to do. */ }
            }
            if (!reason.isEmpty()) notifyListeners("ended", new JSObject().put("reason", reason));
        }

        private void listen() throws OrtException {
            short[] samples = new short[WakeDetector.STEP];
            double loudest = 0;
            double[] recent = new double[FLOOR_STEPS];
            Arrays.fill(recent, 1);
            for (int step = 0, after = 0; reason == null; step++) {
                for (int read = 0; read < samples.length;) {
                    int count = record.read(samples, read, samples.length - read);
                    if (count <= 0) { end("microphone"); return; }
                    read += count;
                }
                if (step % 6 == 0 && inCall()) { end("call"); return; }
                audio.accept(samples);
                int half = samples.length / 2;
                double first = WakeAudio.level(samples, 0, half), second = WakeAudio.level(samples, half, samples.length);
                if (!audio.isHeard()) {
                    recent[step % recent.length] = Math.min(first, second);
                    if (!detector.accept(samples) || reason != null) continue;
                    audio.nameHeard();
                    vibrate();
                    double floor = 1;
                    for (double level : recent) floor = Math.min(floor, level);
                    notifyListeners("heard", new JSObject().put("floor", floor));
                    continue;
                }
                // The end of the name and the vibration are not a question yet.
                if (++after <= 2) continue;
                if (after <= PAUSE_STEPS) loudest = Math.max(loudest, Math.max(first, second));
                if (after == PAUSE_STEPS && loudest < QUIET) beep();
                // The app would take the sound for speech.
                if (after > PAUSE_STEPS && after <= PAUSE_STEPS + 4 && loudest < QUIET) continue;
                JSArray levels = new JSArray();
                levels.put(Double.valueOf(first));
                levels.put(Double.valueOf(second));
                notifyListeners("level", new JSObject().put("levels", levels));
                if (audio.seconds() > MAX_SECONDS) end("microphone");
            }
        }

        private void vibrate() {
            Vibrator vibrator = (Vibrator) getContext().getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator == null) return;
            if (android.os.Build.VERSION.SDK_INT >= 26)
                vibrator.vibrate(VibrationEffect.createOneShot(40, VibrationEffect.DEFAULT_AMPLITUDE));
            else vibrator.vibrate(40);
        }

        /** The user waits for a sign; one who speaks on would only be disturbed. */
        private void beep() {
            try {
                ToneGenerator tone = new ToneGenerator(AudioManager.STREAM_MUSIC, 60);
                tone.startTone(ToneGenerator.TONE_PROP_BEEP, 100);
                getBridge().getWebView().postDelayed(tone::release, 300);
            } catch (RuntimeException ignored) {
                // Without a sound the vibration and the screen remain.
            }
        }
    }
}
