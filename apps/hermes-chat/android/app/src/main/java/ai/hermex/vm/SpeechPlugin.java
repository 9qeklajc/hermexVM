package ai.hermex.vm;

import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaDataSource;
import android.media.MediaPlayer;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;

import androidx.core.content.ContextCompat;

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
    private static final AudioAttributes SPEECH = new AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();

    /** After a longer call or pause only the user continues. */
    private static final long PAUSE_MS = 10 * 60_000;

    private static SpeechPlugin instance;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ArrayList<PluginCall> waiting = new ArrayList<>();
    private TextToSpeech engine;
    private AudioManager audio;
    private boolean ready, destroyed;
    /** Tells the callbacks of the current sound from those of an earlier one. */
    private long serial;
    private boolean playing, silent;
    private MediaPlayer player;
    private boolean prepared;
    private boolean focused;
    /** The service runs, so reading goes on when the app leaves the screen. */
    private boolean background;
    private long pausedAt;
    /** From the first part of a reply to its end, with the pauses in between. */
    private static volatile boolean speaking;

    /** Whoever listens for the name would hear Hermes. */
    static boolean isSpeaking() { return speaking; }

    /** A button of the notification or of a headset. */
    static void command(String action) {
        SpeechPlugin plugin = instance;
        if (plugin == null) return;
        plugin.ui.post(() -> {
            if (!plugin.queue.isPlanned()) return;
            if (ReadingService.PAUSE.equals(action)) plugin.hold();
            else if (ReadingService.RESUME.equals(action)) plugin.queue.resume();
            else if (ReadingService.STOP.equals(action)) plugin.queue.end();
        });
    }

    static void foregroundOnly() {
        SpeechPlugin plugin = instance;
        if (plugin == null) return;
        plugin.background = false;
        if (!MainActivity.inForeground()) plugin.ui.post(plugin.queue::end);
    }

    // Calls, alarms and other players stop the speech; a short notification
    // sound only asks to be louder than us and does not.
    private final AudioManager.OnAudioFocusChangeListener focus = change -> ui.post(() -> focusChanged(change));

    private void focusChanged(int change) {
        if (!focused) return;
        if (change == AudioManager.AUDIOFOCUS_LOSS) {
            hold();
        } else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) queue.pause(true);
        else if (change == AudioManager.AUDIOFOCUS_GAIN
            && SystemClock.elapsedRealtime() - pausedAt < PAUSE_MS) queue.passed();
    }

    /** Until the user continues; other players may go on meanwhile. */
    private void hold() {
        queue.pause(false);
        dropFocus();
    }

    /** Without headphones the reply would go on through the loudspeaker. */
    private final BroadcastReceiver unplugged = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { hold(); }
    };
    private boolean listensForUnplugging;

    private final ReadingQueue queue = new ReadingQueue(new ReadingQueue.Host() {
        @Override public boolean start(ReadingQueue.Part part, int from) {
            if (!takeFocus()) return false;
            if (part.audio != null) playSound(part);
            else speakText(part, from);
            return true;
        }

        @Override public boolean resume(ReadingQueue.Part part, int from) {
            if (player == null || !prepared) return start(part, from);
            if (!takeFocus()) return false;
            try {
                player.start();
                startWatch();
            } catch (IllegalStateException broken) {
                fail();
            }
            return true;
        }

        @Override public void pause() {
            if (player != null && prepared) {
                playing = false;
                ui.removeCallbacks(watch);
                try { player.pause(); } catch (IllegalStateException over) { quiet(); }
            } else quiet(); // The phone's voice cannot pause; it repeats the sentence.
        }

        @Override public void silence() { quiet(); }

        @Override public void wake(long ms) {
            ui.removeCallbacks(dry);
            if (ms == 0) return;
            ReadingService.awake();
            ui.postDelayed(dry, ms);
        }

        @Override public void release() { dropFocus(); }

        @Override public void changed(String state) { stateChanged(state); }

        @Override public void place(String id, int at, boolean done) {
            // Without the text. The page may be frozen or gone when it matters.
            getContext().getSharedPreferences("reading", Context.MODE_PRIVATE).edit()
                .putString("id", id).putInt("at", at).putBoolean("done", done).apply();
            if (!done) notifyListeners("place", new JSObject().put("id", id).put("at", at));
        }
    });

    private final Runnable dry = queue::dry;
    private final Runnable pausedTooLong = queue::end;

    private void stateChanged(String state) {
        ui.removeCallbacks(pausedTooLong);
        if (state.equals("ended")) {
            background = false;
            ReadingService.stop(getContext());
            if (listensForUnplugging) getContext().unregisterReceiver(unplugged);
            listensForUnplugging = false;
        } else {
            boolean paused = state.equals("paused");
            if (paused) {
                pausedAt = SystemClock.elapsedRealtime();
                speaking = false;
                ui.postDelayed(pausedTooLong, PAUSE_MS);
            }
            ReadingService.show(paused);
        }
        notifyListeners("reading", new JSObject().put("state", state));
    }

    // An engine that crashes reports nothing; do not leave the caller waiting.
    private final Runnable watch = new Runnable() {
        @Override public void run() {
            if (!playing) return;
            boolean quiet = player != null ? !player.isPlaying() : engine == null || !engine.isSpeaking();
            if (quiet && silent) {
                if (player == null) closeEngine();
                over("error");
                return;
            }
            silent = quiet;
            ReadingService.awake();
            ui.postDelayed(this, WATCH_MS);
        }
    };

    @Override public void load() { instance = this; }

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
                @Override public void onStart(String id) { started(id); }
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

    /** Ids are the number of the sound, the place in the text and whether it is the last piece. */
    private void report(String id, String status) {
        ui.post(() -> {
            if (id == null || !id.startsWith(serial + ":")) return;
            if (!status.equals("done")) over("error");
            else if (id.endsWith(":last")) over("done");
        });
    }

    private void started(String id) {
        ui.post(() -> {
            if (id != null && id.startsWith(serial + ":")) queue.reached(Integer.parseInt(id.split(":")[1]));
        });
    }

    /** Ends the current sound without a word to the queue. */
    private void quiet() {
        serial++;
        playing = false;
        ui.removeCallbacks(watch);
        if (engine != null) engine.stop();
        if (player != null) player.release();
        player = null;
        prepared = false;
    }

    private void over(String status) {
        quiet();
        queue.finished(status);
    }

    /** Later, as the queue is still busy with starting this sound. */
    private void fail() {
        long own = serial;
        ui.post(() -> { if (own == serial) over("error"); });
    }

    private void dropFocus() {
        if (focused) audio.abandonAudioFocus(focus);
        focused = false;
        speaking = false;
    }

    /** Refused during a phone call. */
    private boolean takeFocus() {
        if (audio == null) audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        if (!focused) focused = audio.requestAudioFocus(focus, AudioManager.STREAM_MUSIC,
            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        if (!focused) return false;
        speaking = true;
        if (BuildConfig.WAKE_WORD) WakePlugin.hush();
        return true;
    }

    private void startWatch() {
        playing = true;
        silent = false;
        ui.removeCallbacks(watch);
        ui.postDelayed(watch, WATCH_MS);
        ReadingService.awake();
    }

    private boolean mayStart() {
        KeyguardManager lock = (KeyguardManager) getContext().getSystemService(Context.KEYGUARD_SERVICE);
        return !destroyed && MainActivity.inForeground() && !lock.isKeyguardLocked();
    }

    /**
     * A reply that may be read to its end while the app is not on the screen. It
     * can only begin on the screen. Its parts follow with speak() and play().
     */
    @PluginMethod public void openReading(PluginCall call) {
        ui.post(() -> {
            String text = call.getString("text", "");
            JSArray list = call.getArray("cuts");
            int[] cuts = new int[list == null ? 0 : list.length()];
            for (int i = 0; i < cuts.length; i++) cuts[i] = list.optInt(i);
            if (text.isEmpty() || cuts.length == 0 || cuts[0] < 0 || cuts[cuts.length - 1] >= text.length() || !mayStart()) {
                queue.end();
                call.reject("Not now");
                return;
            }
            queue.open(new ReadingQueue.Plan(call.getString("id", ""), text, cuts, call.getFloat("rate", 1f)));
            background = ReadingService.start(getContext());
            ContextCompat.registerReceiver(getContext(), unplugged,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
            listensForUnplugging = true;
            call.resolve();
        });
    }

    /** Who reads the rest if the page cannot hand it over any more. */
    @PluginMethod public void restVoice(PluginCall call) {
        ui.post(() -> {
            queue.voice(call.getString("id", ""), call.getString("voiceId"), call.getBoolean("allowNetwork", false));
            call.resolve();
        });
    }

    @PluginMethod public void pause(PluginCall call) {
        ui.post(() -> { hold(); call.resolve(); });
    }

    @PluginMethod public void resume(PluginCall call) {
        ui.post(() -> { queue.resume(); call.resolve(); });
    }

    /** How far the last reading came, also if the app was closed meanwhile. */
    @PluginMethod public void lastPlace(PluginCall call) {
        SharedPreferences saved = getContext().getSharedPreferences("reading", Context.MODE_PRIVATE);
        call.resolve(new JSObject().put("id", saved.getString("id", "")).put("at", saved.getInt("at", 0))
            .put("done", saved.getBoolean("done", false)));
    }

    private void add(PluginCall call, byte[] sound) {
        ReadingQueue.Part part = new ReadingQueue.Part();
        String order = call.getString("part");
        part.audio = sound;
        part.text = call.getString("text", "");
        part.voice = call.getString("voiceId");
        part.network = call.getBoolean("allowNetwork", false);
        part.rate = call.getFloat("rate", 1f);
        part.at = call.getInt("at", -1);
        part.end = call.getInt("end", -1);
        part.next = "next".equals(order);
        part.alone = order == null;
        part.again = call.getBoolean("again", false);
        part.answer = status -> call.resolve(new JSObject().put("result", status));
        // Anything else than a planned reading is only heard while the app is on the screen.
        if (destroyed || (part.at < 0 && !mayStart())) {
            queue.end();
            part.answer.result("stopped");
        } else queue.add(part);
    }

    @PluginMethod public void speak(PluginCall call) { ui.post(() -> add(call, null)); }

    private void speakText(ReadingQueue.Part part, int from) {
        quiet();
        Voice voice = null;
        for (Voice candidate : voices())
            if (candidate.getName().equals(part.voice)) voice = candidate;
        if (part.text.isEmpty() || voice == null
            || (voice.isNetworkConnectionRequired() && !part.network)
            || engine.setVoice(voice) != TextToSpeech.SUCCESS
            || engine.setSpeechRate(part.rate) != TextToSpeech.SUCCESS) {
            fail();
            return;
        }
        int limit = TextToSpeech.getMaxSpeechInputLength();
        for (int start = from; start < part.text.length();) {
            int end = queue.pieceEnd(part, start, limit);
            String id = serial + ":" + start + (end == part.text.length() ? ":last" : "");
            if (engine.speak(part.text.substring(start, end), TextToSpeech.QUEUE_ADD, null, id) != TextToSpeech.SUCCESS) {
                closeEngine(); // Its service is gone; the next request opens a new one.
                fail();
                return;
            }
            start = end;
        }
        startWatch();
    }

    /** Plays one part from memory, so no spoken text is left in a file. */
    @PluginMethod public void play(PluginCall call) {
        byte[] sound;
        try {
            sound = Base64.decode(call.getString("audio", ""), Base64.DEFAULT);
        } catch (IllegalArgumentException broken) {
            sound = new byte[0];
        }
        byte[] decoded = sound;
        ui.post(() -> add(call, decoded));
    }

    private void playSound(ReadingQueue.Part part) {
        quiet();
        if (part.audio.length == 0) { fail(); return; }
        long own = serial;
        player = new MediaPlayer();
        player.setAudioAttributes(SPEECH);
        player.setOnCompletionListener(done -> { if (own == serial) over("done"); });
        player.setOnErrorListener((failed, what, extra) -> { if (own == serial) over("error"); return true; });
        player.setOnPreparedListener(ready -> {
            if (own != serial) return;
            try {
                if (part.rate != 1f) ready.setPlaybackParams(ready.getPlaybackParams().setSpeed(part.rate));
                ready.start();
                prepared = true;
            } catch (RuntimeException unsupported) {
                over("error");
            }
        });
        try {
            player.setDataSource(new Clip(part.audio));
            player.prepareAsync();
        } catch (RuntimeException unreadable) {
            fail();
            return;
        }
        startWatch();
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
        ui.post(() -> { queue.end(); call.resolve(); });
    }

    @Override protected void handleOnPause() {
        ui.post(() -> { if (!queue.isPlanned() || !background) queue.end(); });
    }

    @Override protected void handleOnDestroy() {
        ui.post(() -> {
            destroyed = true;
            queue.end();
            closeEngine();
            for (PluginCall call : waiting) resolveVoices(call);
            waiting.clear();
            if (instance == this) instance = null;
        });
    }
}
