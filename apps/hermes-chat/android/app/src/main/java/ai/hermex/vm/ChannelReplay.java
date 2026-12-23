package ai.hermex.vm;

import org.json.JSONException;
import org.json.JSONObject;

/** Only an app sync can establish or replace the authoritative store. */
final class ChannelReplay {
    enum Alert { NONE, MESSAGE, SYNC_HINT }

    private String storeId;
    private long seen;
    private long notified;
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
            state.provisionalStore = json.optString("provisionalStore", null);
            state.unknownStoreAlerted = json.optString("unknownStoreAlerted", null);
        } catch (JSONException e) {
            return new ChannelReplay();
        }
        return state;
    }

    String serialize() {
        try {
            return new JSONObject().put("syncedStore", storeId).put("seen", seen).put("notified", notified)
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
        return bell.seq > seen && bell.seq > notified ? Alert.MESSAGE : Alert.NONE;
    }

    void recordNotification(ChannelDoorbell bell, Alert alert) {
        if (alert == Alert.SYNC_HINT) unknownStoreAlerted = bell.storeId;
        else if (alert == Alert.MESSAGE) {
            if (storeId == null) provisionalStore = bell.storeId;
            notified = Math.max(notified, bell.seq);
        }
    }

    void setSeen(String id, long seq) {
        if (!id.equals(storeId)) {
            if (!id.equals(provisionalStore)) notified = 0;
            storeId = id;
            provisionalStore = null;
            unknownStoreAlerted = null;
            seen = 0;
        }
        seen = Math.max(seen, seq);
    }
}
