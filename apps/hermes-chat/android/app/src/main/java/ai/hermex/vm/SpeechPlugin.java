package ai.hermex.vm;

import android.app.KeyguardManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;

/** Reads text aloud with the phone's own voices; all state lives on the main thread. */
@CapacitorPlugin(name = "SpeechOutput")
public class SpeechPlugin extends Plugin {
    private static final long WATCH_MS = 2000;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ArrayList<PluginCall> waiting = new ArrayList<>();
    private TextToSpeech engine;
    private AudioManager audio;
    private boolean ready, destroyed;
    private PluginCall current;
    /** Tells the callbacks of the current speech from those of an earlier one. */
    private long serial;
    private boolean silent;
    private static volatile boolean speaking;

    /** Whoever listens for the name would hear Hermes. */
    static boolean isSpeaking() { return speaking; }

    // Calls, alarms and other players stop the speech; a short notification
    // sound only asks to be louder than us and does not.
    private final AudioManager.OnAudioFocusChangeListener focus = change -> {
        if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
            ui.post(() -> finish("stopped"));
    };

    // An engine that crashes reports nothing; do not leave the caller waiting.
    private final Runnable watch = new Runnable() {
        @Override public void run() {
            if (current == null || engine == null) return;
            boolean quiet = !engine.isSpeaking();
            if (quiet && silent) { closeEngine(); finish("error"); return; }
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
            engine.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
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
        speaking = false;
        serial++;
        ui.removeCallbacks(watch);
        if (engine != null && !status.equals("done")) engine.stop();
        if (audio != null) audio.abandonAudioFocus(focus);
        JSObject result = new JSObject();
        result.put("result", status);
        call.resolve(result);
    }

    @PluginMethod public void speak(PluginCall call) {
        ui.post(() -> {
            finish("stopped");
            current = call;
            KeyguardManager lock = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
            if (destroyed || !MainActivity.inForeground() || lock.isKeyguardLocked()) { finish("stopped"); return; }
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
            if (audio == null) audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            // Refused during a phone call.
            if (audio.requestAudioFocus(focus, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { finish("stopped"); return; }
            speaking = true;
            if (BuildConfig.WAKE_WORD) WakePlugin.hush();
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
            silent = false;
            ui.postDelayed(watch, WATCH_MS);
        });
    }

    @PluginMethod public void stop(PluginCall call) {
        ui.post(() -> { finish("stopped"); call.resolve(); });
    }

    @Override protected void handleOnPause() { ui.post(() -> finish("stopped")); }

    @Override protected void handleOnDestroy() {
        ui.post(() -> {
            destroyed = true;
            finish("stopped");
            closeEngine();
            for (PluginCall call : waiting) resolveVoices(call);
            waiting.clear();
        });
    }
}
