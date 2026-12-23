package ai.hermex.vm;

import android.app.KeyguardManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaDataSource;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/** Reads text aloud with the phone's own voices, or plays speech from the server; all state lives on the main thread. */
@CapacitorPlugin(name = "SpeechOutput")
public class SpeechPlugin extends Plugin {
    private static final long WATCH_MS = 2000;
    /** Other players may go on when the next part of a reply takes longer. */
    private static final long GAP_MS = 10000;
    private static final AudioAttributes SPEECH = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ArrayList<PluginCall> waiting = new ArrayList<>();
    private TextToSpeech engine;
    private AudioManager audio;
    private boolean ready, destroyed;
    private PluginCall current;
    /** Tells the callbacks of the current speech from those of an earlier one. */
    private long serial;
    private boolean silent;
    private MediaPlayer player;
    /** The current call is one part of a longer reply. */
    private boolean parted;
    /** A reply goes on: more parts may follow until stop, pause or a loss of focus. */
    private boolean open;
    private boolean focused;
    /** From the first part of a reply to its end, with the pauses in between. */
    private static volatile boolean speaking;

    /** Whoever listens for the name would hear Hermes. */
    static boolean isSpeaking() { return speaking; }

    // Calls, alarms and other players stop the speech; a short notification
    // sound only asks to be louder than us and does not.
    private final AudioManager.OnAudioFocusChangeListener focus = change -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
            ui.post(this::end);
    };

    private final Runnable gap = this::release;

    // An engine that crashes reports nothing; do not leave the caller waiting.
    private final Runnable watch = new Runnable() {
        @Override public void run() {
            if (current == null || (player == null && engine == null)) return;
            boolean quiet = player != null ? !player.isPlaying() : !engine.isSpeaking();
            if (quiet && silent) {
                if (player == null) closeEngine();
                finish("error");
                return;
            }
            silent = quiet;
            ui.postDelayed(this, WATCH_MS);
        }
    };

    @PluginMethod public void listVoices(PluginCall call) {
        ui.post(() -> {
            if (destroyed || ready) { resolveVoices(call); return; }
            waiting.add(call);
            if (engine != null) return;
            engine = new TextToSpeech(getContext(), status -> ui.post(() -> opened(status)));
        });
    }

    private void opened(int status) {
        if (destroyed || engine == null) return;
        if (status == TextToSpeech.SUCCESS) {
            ready = true;
            engine.setAudioAttributes(SPEECH);
            engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) {}
                @Override public void onDone(String id) { report(id, "done"); }
                @Override public void onError(String id) { report(id, "error"); }
                @Override public void onStop(String id, boolean interrupted) { report(id, "stopped"); }
            });
        } else {
            closeEngine(); // The next request tries again: an engine may be installed by then.
        }
        for (PluginCall call : waiting) resolveVoices(call);
        waiting.clear();
    }

    private void closeEngine() {
        if (engine != null) engine.shutdown();
        engine = null;
        ready = false;
    }

    /** Installed voices, the best ones first. */
    private List<Voice> voices() {
        ArrayList<Voice> installed = new ArrayList<>();
        if (!ready) return installed;
        try {
            Set<Voice> all = engine.getVoices();
            if (all != null) for (Voice voice : all) {
                Set<String> features = voice.getFeatures();
                if (features == null || !features.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED))
                    installed.add(voice);
            }
        } catch (RuntimeException broken) {
            // Some engines fail here instead of returning nothing.
        }
        installed.sort((a, b) -> a.getQuality() != b.getQuality()
            ? b.getQuality() - a.getQuality() : a.getName().compareTo(b.getName()));
        return installed;
    }

    private void resolveVoices(PluginCall call) {
        JSArray list = new JSArray();
        for (Voice voice : voices()) {
            JSObject row = new JSObject();
            row.put("id", voice.getName());
            row.put("name", voice.getName());
            row.put("lang", voice.getLocale().toLanguageTag());
            row.put("offline", !voice.isNetworkConnectionRequired());
            list.put(row);
        }
        JSObject result = new JSObject();
        result.put("voices", list);
        call.resolve(result);
    }

    private void report(String id, String status) {
        ui.post(() -> {
            if (id == null || !id.startsWith(serial + ":")) return;
            if (!status.equals("done") || id.endsWith(":last")) finish(status);
        });
    }

    private void finish(String status) {
        if (current == null) return;
        PluginCall call = current;
        current = null;
        serial++;
        ui.removeCallbacks(watch);
        if (engine != null && !status.equals("done")) engine.stop();
        if (player != null) player.release();
        player = null;
        // After an error, the phone's voice may read the same part.
        if (parted && !status.equals("stopped")) ui.postDelayed(gap, GAP_MS);
        else close();
        JSObject result = new JSObject();
        result.put("result", status);
        call.resolve(result);
    }

    private void release() {
        ui.removeCallbacks(gap);
        if (focused) audio.abandonAudioFocus(focus);
        focused = false;
        speaking = false;
    }

    private void close() {
        open = false;
        release();
    }

    /** Silence now, also between two parts; a later part does not start. */
    private void end() {
        finish("stopped");
        close();
    }

    /** Takes over the call; false if it was answered because nothing may be heard now. */
    private boolean begin(PluginCall call) {
        String part = call.getString("part");
        boolean next = "next".equals(part);
        if (next) finish("stopped");
        else end();
        current = call;
        parted = part != null;
        KeyguardManager lock = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        if (!destroyed && MainActivity.inForeground() && !lock.isKeyguardLocked() && (!next || open)) return true;
        finish("stopped");
        return false;
    }

    /** Refused during a phone call; then the call is answered. */
    private boolean takeFocus() {
        ui.removeCallbacks(gap);
        if (audio == null) audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (!focused) focused = audio.requestAudioFocus(focus, AudioManager.STREAM_MUSIC,
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        if (!focused) { finish("stopped"); return false; }
        open = true;
        speaking = true;
        if (BuildConfig.WAKE_WORD) WakePlugin.hush();
        return true;
    }

    private void startWatch() {
        silent = false;
        ui.postDelayed(watch, WATCH_MS);
    }

    @PluginMethod public void speak(PluginCall call) {
        ui.post(() -> {
            if (!begin(call)) return;
            String text = call.getString("text", "");
            Voice voice = null;
            for (Voice candidate : voices())
                if (candidate.getName().equals(call.getString("voiceId"))) voice = candidate;
            if (text.isEmpty() || voice == null
                || (voice.isNetworkConnectionRequired() && !call.getBoolean("allowNetwork", false))
                || engine.setVoice(voice) != TextToSpeech.SUCCESS
                || engine.setSpeechRate(call.getFloat("rate", 1f)) != TextToSpeech.SUCCESS) {
                finish("error");
                return;
            }
            if (!takeFocus()) return;
            int limit = TextToSpeech.getMaxSpeechInputLength();
            for (int start = 0; start < text.length();) {
                int end = SpeechText.pieceEnd(text, start, limit);
                String id = serial + ":" + (end == text.length() ? "last" : start);
                if (engine.speak(text.substring(start, end), TextToSpeech.QUEUE_ADD, null, id) != TextToSpeech.SUCCESS) {
                    closeEngine(); // Its service is gone; the next request opens a new one.
                    finish("error");
                    return;
                }
                start = end;
            }
            startWatch();
        });
    }

    /** Plays one part from memory, so no spoken text is left in a file. */
    @PluginMethod public void play(PluginCall call) {
        byte[] sound;
        try {
            sound = Base64.decode(call.getString("audio", ""), Base64.DEFAULT);
        } catch (IllegalArgumentException broken) {
            sound = new byte[0];
        }
        Clip clip = new Clip(sound);
        ui.post(() -> {
            if (!begin(call)) return;
            if (clip.getSize() == 0) { finish("error"); return; }
            if (!takeFocus()) return;
            long own = serial;
            float rate = call.getFloat("rate", 1f);
            player = new MediaPlayer();
            player.setAudioAttributes(SPEECH);
            player.setOnCompletionListener(done -> { if (own == serial) finish("done"); });
            player.setOnErrorListener((failed, what, extra) -> { if (own == serial) finish("error"); return true; });
            player.setOnPreparedListener(prepared -> {
                if (own != serial) return;
                try {
                    if (rate != 1f) prepared.setPlaybackParams(prepared.getPlaybackParams().setSpeed(rate));
                    prepared.start();
                } catch (RuntimeException unsupported) {
                    finish("error");
                }
            });
            try {
                player.setDataSource(clip);
                player.prepareAsync();
            } catch (RuntimeException unreadable) {
                finish("error");
                return;
            }
            startWatch();
        });
    }

    private static final class Clip extends MediaDataSource {
        private final byte[] data;

        Clip(byte[] data) { this.data = data; }

        @Override public long getSize() { return data.length; }

        @Override public int readAt(long position, byte[] buffer, int offset, int size) {
            if (position >= data.length) return -1;
            int count = (int) Math.min(size, data.length - position);
            System.arraycopy(data, (int) position, buffer, offset, count);
            return count;
        }

        @Override public void close() {}
    }

    @PluginMethod public void stop(PluginCall call) {
        ui.post(() -> { end(); call.resolve(); });
    }

    @Override protected void handleOnPause() { ui.post(this::end); }

    @Override protected void handleOnDestroy() {
        ui.post(() -> {
            destroyed = true;
            end();
            closeEngine();
            for (PluginCall call : waiting) resolveVoices(call);
            waiting.clear();
        });
    }
}
