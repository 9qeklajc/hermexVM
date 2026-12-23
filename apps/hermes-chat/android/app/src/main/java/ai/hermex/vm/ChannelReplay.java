package ai.hermex.vm;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/** Only an app sync can establish or replace the authoritative store. */
final class ChannelReplay {
    enum Alert { NONE, MESSAGE, SYNC_HINT }

    private String storeId;
    // For every channel; each map holds the channels that are further.
    private long seen;
    private long notified;
    private Map<String, Long> channelsSeen = new HashMap<>();
    private Map<String, Long> channelsNotified = new HashMap<>();
    private String provisionalStore;
    private String unknownStoreAlerted;

    static ChannelReplay restore(String data) {
        ChannelReplay state = new ChannelReplay();
        if (data == null) return state;
        try {
            JSONObject json = new JSONObject(data);
            state.storeId = json.optString("syncedStore", null);
            state.seen = json.optLong("seen");
            state.notified = json.optLong("notified");
            state.channelsSeen = positions(json.optJSONObject("channelsSeen"));
            state.channelsNotified = positions(json.optJSONObject("channelsNotified"));
            state.provisionalStore = json.optString("provisionalStore", null);
            state.unknownStoreAlerted = json.optString("unknownStoreAlerted", null);
        } catch (JSONException e) {
            return new ChannelReplay();
        }
        return state;
    }

    static Map<String, Long> positions(JSONObject json) {
        Map<String, Long> positions = new HashMap<>();
        if (json == null) return positions;
        for (Iterator<String> channels = json.keys(); channels.hasNext(); ) {
            String channel = channels.next();
            long seq = json.optLong(channel, -1);
            if (ChannelDoorbell.validChannel(channel) && seq >= 0) positions.put(channel, seq);
        }
        return positions;
    }

    private static long position(long all, Map<String, Long> channels, String channel) {
        Long own = channels.get(channel);
        return own == null ? all : Math.max(all, own);
    }

    String serialize() {
        try {
            return new JSONObject().put("syncedStore", storeId).put("seen", seen).put("notified", notified)
                    .put("channelsSeen", new JSONObject(channelsSeen)).put("channelsNotified", new JSONObject(channelsNotified))
                    .put("provisionalStore", provisionalStore).put("unknownStoreAlerted", unknownStoreAlerted).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    Alert alert(ChannelDoorbell bell) {
        String current = storeId != null ? storeId : provisionalStore;
        if (current != null && !bell.storeId.equals(current)) {
            return unknownStoreAlerted == null ? Alert.SYNC_HINT : Alert.NONE;
        }
        // By channel: relays send stored doorbells newest first.
        return bell.seq > position(seen, channelsSeen, bell.channel)
                && bell.seq > position(notified, channelsNotified, bell.channel) ? Alert.MESSAGE : Alert.NONE;
    }

    void recordNotification(ChannelDoorbell bell, Alert alert) {
        if (alert == Alert.SYNC_HINT) unknownStoreAlerted = bell.storeId;
        else if (alert == Alert.MESSAGE) {
            if (storeId == null) provisionalStore = bell.storeId;
            channelsNotified.put(bell.channel, Math.max(bell.seq, position(notified, channelsNotified, bell.channel)));
        }
    }

    void setSeen(String id, long seq, Map<String, Long> channels) {
        if (!id.equals(storeId)) {
            if (!id.equals(provisionalStore)) {
                notified = 0;
                channelsNotified.clear();
            }
            storeId = id;
            provisionalStore = null;
            unknownStoreAlerted = null;
            seen = 0;
            channelsSeen.clear();
        }
        seen = Math.max(seen, seq);
        for (Map.Entry<String, Long> entry : channels.entrySet()) {
            channelsSeen.put(entry.getKey(), Math.max(entry.getValue(), position(seen, channelsSeen, entry.getKey())));
        }
    }

    /** Channels whose notification the user has read in the app. */
    List<String> readNotifications() {
        List<String> read = new ArrayList<>();
        for (Map.Entry<String, Long> entry : channelsNotified.entrySet()) {
            if (entry.getValue() <= position(seen, channelsSeen, entry.getKey())) read.add(entry.getKey());
        }
        return read;
    }
}
