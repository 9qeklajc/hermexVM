package ai.hermex.vm;

import android.content.Context;
import android.content.SharedPreferences;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import okhttp3.Request;
import okio.ByteString;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class ChannelState {
    private static final String CONFIG = "configuration";
    private static final String CLAIMS = "approvalClaims";
    private static final int MAX_CLAIMS = 100;
    private static final String PAGE_LOADING = "approvalPageLoading";
    private static final long PAGE_REST_MILLIS = 15 * 60_000L;
    // Where @capacitor/preferences keeps the connections; see STORAGE_KEY in store.tsx.
    private static final String APP_STORE = "CapacitorStorage";
    private static final String CONNECTIONS = "hermexvm.connections.contextvm.v3";
    final String bridge;
    final String client;
    final String keyHex;
    final byte[] key;
    final List<String> relays;

    private ChannelState(String bridge, String client, String key, List<String> relays) {
        this.bridge = bridge;
        this.client = client;
        this.keyHex = key;
        this.key = ByteString.decodeHex(key).toByteArray();
        this.relays = relays;
    }

    static ChannelState fromJson(JSONObject json) throws JSONException {
        String bridge = hex(json.getString("bridgePubkey"));
        String client = hex(json.getString("clientPubkey"));
        String key = hex(json.getString("conversationKey"));
        JSONArray urls = json.getJSONArray("relays");
        if (urls.length() == 0 || urls.length() > 32) throw new IllegalArgumentException();
        List<String> relays = new ArrayList<>();
        for (int i = 0; i < urls.length(); i++) {
            String url = urls.getString(i);
            if (url.length() > 2048 || !(url.startsWith("wss://") || url.startsWith("ws://"))) throw new IllegalArgumentException();
            new Request.Builder().url(url).build();
            if (!relays.contains(url)) relays.add(url);
        }
        return new ChannelState(bridge, client, key, relays);
    }

    private static String hex(String value) {
        if (!value.matches("[0-9a-f]{64}")) throw new IllegalArgumentException();
        return value;
    }

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("hermex_channel", Context.MODE_PRIVATE);
    }

    static synchronized ChannelState load(Context context) {
        String stored = prefs(context).getString(CONFIG, null);
        if (stored == null) return null;
        try {
            return fromJson(new JSONObject(stored));
        } catch (JSONException | IllegalArgumentException e) {
            return null;
        }
    }

    static synchronized void save(Context context, ChannelState state, String storeId, long seq, Map<String, Long> channels) throws JSONException {
        JSONObject json = new JSONObject().put("bridgePubkey", state.bridge).put("clientPubkey", state.client)
                .put("conversationKey", state.keyHex).put("relays", new JSONArray(state.relays));
        SharedPreferences store = prefs(context);
        SharedPreferences.Editor transaction = store.edit().putString(CONFIG, json.toString());
        if (storeId != null) {
            ChannelReplay replay = state.replay(store);
            replay.setSeen(storeId, seq, channels);
            transaction.putString(state.replayKey(), replay.serialize());
        }
        if (!transaction.commit()) throw new IllegalStateException("Could not save channel state");
    }

    static synchronized void stop(Context context) {
        if (!prefs(context).edit().remove(CONFIG).commit()) throw new IllegalStateException("Could not clear channel state");
    }

    /** Remove one identity, or all of them when bridge is null. */
    static synchronized void forget(Context context, String bridge, String client) {
        SharedPreferences.Editor transaction = prefs(context).edit();
        if (bridge == null) {
            transaction.clear();
        } else {
            transaction.remove(replayKey(bridge, client)).remove(cursorKey(bridge, client));
            ChannelState state = load(context);
            if (state != null && state.bridge.equals(bridge) && state.client.equals(client)) transaction.remove(CONFIG);
        }
        if (!transaction.commit()) throw new IllegalStateException("Could not clear channel state");
    }

    /** Returns the channels whose notification has been read. */
    static synchronized List<String> setSeen(Context context, String storeId, long seq, Map<String, Long> channels) {
        ChannelState state = load(context);
        if (state == null) return Collections.emptyList();
        SharedPreferences store = prefs(context);
        ChannelReplay replay = state.replay(store);
        replay.setSeen(storeId, seq, channels);
        if (!store.edit().putString(state.replayKey(), replay.serialize()).commit()) {
            throw new IllegalStateException("Could not save channel position");
        }
        return replay.readNotifications();
    }

    interface Notify { boolean post(ChannelDoorbell bell, ChannelReplay.Alert alert); }

    static synchronized void received(Context context, ChannelState subscription, ChannelDoorbell bell, Notify notify) {
        if (!subscription.sameAs(load(context))) return;
        SharedPreferences store = prefs(context);
        ChannelReplay replay = subscription.replay(store);
        ChannelReplay.Alert alert = replay.alert(bell);
        if (alert == ChannelReplay.Alert.NONE || !notify.post(bell, alert)) return;
        replay.recordNotification(bell, alert);
        String key = subscription.replayKey();
        String data = replay.serialize();
        if (!store.edit().putString(key, data).commit()) {
            // commit() updates the in-process preferences even on disk failure.
            // Retry asynchronously; never overwrite a newer sync or a profile deletion.
            new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(() -> retryReplay(store, key, data), 1000);
        }
    }

    private static synchronized void retryReplay(SharedPreferences store, String key, String data) {
        if (data.equals(store.getString(key, null))) store.edit().putString(key, data).apply();
    }

    /**
     * The connection the app uses now, for the page that answers approvals. Read
     * for every use and never copied, so it ends with the account. Empty without one.
     */
    static String account(Context context) {
        ChannelState state = load(context);
        String stored = context.getSharedPreferences(APP_STORE, Context.MODE_PRIVATE).getString(CONNECTIONS, null);
        if (state == null || stored == null) return "";
        try {
            JSONObject connections = new JSONObject(stored);
            JSONArray profiles = connections.getJSONArray("profiles");
            for (int i = 0; i < profiles.length(); i++) {
                JSONObject profile = profiles.getJSONObject(i);
                if (!profile.getString("id").equals(connections.getString("activeId"))) continue;
                JSONObject account = new JSONObject().put("config", profile.getJSONObject("config"))
                        .put("bridgePubkey", state.bridge).put("clientPubkey", state.client);
                String cursor = prefs(context).getString(cursorKey(state.bridge, state.client), null);
                if (cursor != null) account.put("cursor", new JSONObject(cursor));
                return account.toString();
            }
        } catch (JSONException ignored) {
            // As without an account.
        }
        return "";
    }

    /**
     * Whether the approval page may start loading. If the process ended the last
     * time, it is left alone for a while, so that messages still get through.
     */
    static synchronized boolean pageLoading(Context context, boolean loading) {
        SharedPreferences store = prefs(context);
        if (!loading) return store.edit().remove(PAGE_LOADING).commit();
        long now = System.currentTimeMillis();
        long before = store.getLong(PAGE_LOADING, 0);
        if (before <= now && now - before < PAGE_REST_MILLIS) return false;
        return store.edit().putLong(PAGE_LOADING, now).commit();
    }

    /** Runs the action unless the account is gone; a logout waits for it and then cleans up. */
    static synchronized void ifActive(Context context, String bridge, String client, Runnable action) {
        ChannelState state = load(context);
        if (state != null && state.bridge.equals(bridge) && state.client.equals(client)) action.run();
    }

    /** Older requests have all ended, so reading can start here next time. */
    static synchronized void saveCursor(Context context, ChannelState state, String storeId, long seq) {
        if (!state.sameAs(load(context)) || !ChannelDoorbell.validStoreId(storeId) || seq < 0) return;
        try {
            prefs(context).edit().putString(cursorKey(state.bridge, state.client),
                    new JSONObject().put("storeId", storeId).put("seq", seq).toString()).apply();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Answers that left, or may have left, the phone. */
    static ApprovalDesk.Claims claims(Context context) {
        return new ApprovalDesk.Claims() {
            @Override public boolean claimed(String key) {
                synchronized (ChannelState.class) { return read().contains(key); }
            }
            @Override public boolean claim(String key) {
                synchronized (ChannelState.class) {
                    List<String> claims = read();
                    if (claims.contains(key)) return false;
                    claims.add(key);
                    return write(claims.subList(Math.max(0, claims.size() - MAX_CLAIMS), claims.size()));
                }
            }
            @Override public void release(String key) {
                synchronized (ChannelState.class) {
                    List<String> claims = read();
                    if (claims.remove(key)) write(claims);
                }
            }
            private List<String> read() {
                List<String> claims = new ArrayList<>();
                try {
                    JSONArray stored = new JSONArray(prefs(context).getString(CLAIMS, "[]"));
                    for (int i = 0; i < stored.length(); i++) claims.add(stored.getString(i));
                } catch (JSONException ignored) {
                    // Nothing readable was claimed.
                }
                return claims;
            }
            private boolean write(List<String> claims) {
                return prefs(context).edit().putString(CLAIMS, new JSONArray(claims).toString()).commit();
            }
        };
    }

    boolean sameAs(ChannelState other) {
        return other != null && bridge.equals(other.bridge) && client.equals(other.client)
                && keyHex.equals(other.keyHex) && relays.equals(other.relays);
    }

    private String replayKey() { return replayKey(bridge, client); }
    private static String replayKey(String bridge, String client) { return "replay:" + bridge + ":" + client; }
    private static String cursorKey(String bridge, String client) { return "approvalCursor:" + bridge + ":" + client; }
    private ChannelReplay replay(SharedPreferences store) {
        return ChannelReplay.restore(store.getString(replayKey(), null));
    }
}
