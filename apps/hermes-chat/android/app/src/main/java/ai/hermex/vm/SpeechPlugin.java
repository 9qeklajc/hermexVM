package ai.hermex.vm;

import android.app.KeyguardManager;
import android.content.Context;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import com.getcapacitor.*;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.ArrayList;
import java.util.Set;

@CapacitorPlugin(name="SpeechOutput")
public class SpeechPlugin extends Plugin {
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ArrayList<PluginCall> waiting = new ArrayList<>();
    private TextToSpeech engine;
    private AudioManager audio;
    private boolean initialized, destroyed;
    private PluginCall current;
    private long serial;
    private final AudioManager.OnAudioFocusChangeListener focus = change -> {
        if (change < 0) ui.post(() -> finish("stopped"));
    };
    private boolean installed(Voice v) {
        return v.getFeatures() == null || !v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED);
    }
    @PluginMethod public void listVoices(PluginCall call) {
        ui.post(() -> {
            if (destroyed || initialized) { voices(call); return; }
            waiting.add(call);
            if (engine != null) return;
            audio = (AudioManager)getContext().getSystemService(Context.AUDIO_SERVICE);
            engine = new TextToSpeech(getContext(), status -> ui.post(() -> {
                if (destroyed) return;
                initialized = true;
                if (status != TextToSpeech.SUCCESS) { engine.shutdown(); engine = null; }
                else engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                    public void onStart(String id) {}
                    public void onDone(String id) { callback(id, "done"); }
                    public void onError(String id) { callback(id, "error"); }
                    public void onStop(String id, boolean interrupted) { callback(id, "stopped"); }
                });
                for (PluginCall pending : waiting) voices(pending);
                waiting.clear();
            }));
        });
    }
    private void voices(PluginCall call) {
        JSArray list = new JSArray();
        Set<Voice> voices = engine == null ? null : engine.getVoices();
        if (voices != null) for (Voice v : voices) if (installed(v)) {
            JSObject row = new JSObject(); row.put("id", v.getName()); row.put("name", v.getName());
            row.put("lang", v.getLocale().toLanguageTag()); row.put("offline", !v.isNetworkConnectionRequired()); list.put(row);
        }
        JSObject result = new JSObject(); result.put("voices",list); call.resolve(result);
    }
    private void callback(String id, String status) {
        ui.post(() -> { if (id != null && id.startsWith(serial + ":") && (!status.equals("done") || id.endsWith(":last"))) finish(status); });
    }
    private void finish(String status) {
        if (current == null) return;
        PluginCall pending = current; current = null; serial++;
        if (engine != null && !status.equals("done")) engine.stop();
        if (audio != null) audio.abandonAudioFocus(focus);
        JSObject result = new JSObject(); result.put("result",status); pending.resolve(result);
    }
    @PluginMethod public void speak(PluginCall call) {
        ui.post(() -> {
            finish("stopped"); current = call;
            KeyguardManager lock = (KeyguardManager)getContext().getSystemService(Context.KEYGUARD_SERVICE);
            if (!MainActivity.inForeground() || lock.isKeyguardLocked()) { finish("stopped"); return; }
            String text = call.getString("text", "");
            Set<Voice> voices = engine == null ? null : engine.getVoices();
            Voice voice = null;
            if (voices != null) for (Voice v : voices) if (v.getName().equals(call.getString("voiceId")) && installed(v)) voice = v;
            if (voice == null || (voice.isNetworkConnectionRequired() && !call.getBoolean("allowNetwork",false)) || text.isEmpty() || engine.setVoice(voice) != TextToSpeech.SUCCESS || engine.setSpeechRate(call.getFloat("rate",1f)) != TextToSpeech.SUCCESS || audio.requestAudioFocus(focus,AudioManager.STREAM_MUSIC,AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) { finish("error"); return; }
            int limit = TextToSpeech.getMaxSpeechInputLength();
            for (int start = 0; start < text.length();) {
                int end = Math.min(start + limit,text.length());
                if (end < text.length()) {
                    int space = text.lastIndexOf(' ', end - 1);
                    if (space > start) end = space + 1;
                    else if (Character.isHighSurrogate(text.charAt(end - 1))) end--;
                }
                String id = serial + ":" + (end == text.length() ? "last" : start);
                if (engine.speak(text.substring(start,end),TextToSpeech.QUEUE_ADD,null,id) != TextToSpeech.SUCCESS) { finish("error"); break; }
                start = end;
            }
        });
    }
    @PluginMethod public void stop(PluginCall call) { ui.post(() -> { finish("stopped"); call.resolve(); }); }
    @Override protected void handleOnPause() { ui.post(() -> finish("stopped")); }
    @Override protected void handleOnDestroy() { ui.post(() -> {
        destroyed = true; finish("stopped"); if (engine != null) engine.shutdown(); engine = null;
        for (PluginCall call : waiting) voices(call); waiting.clear();
    }); }
}
