package ai.hermex.vm;

import java.util.ArrayDeque;
import java.util.Deque;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Seen and notified sequences are independent and scoped to the current store. */
final class ChannelReplay {
    private static final int RETIRED_LIMIT = 32;
    private final Deque<String> retired = new ArrayDeque<>();
    private String storeId;
    private long seen;
    private long notified;
    private long latestEventTime;

    static ChannelReplay restore(String data) {
        ChannelReplay state = new ChannelReplay();
        if (data == null) return state;
        try {
            JSONObject json = new JSONObject(data);
            state.storeId = json.optString("storeId", null);
            state.seen = json.optLong("seen");
            state.notified = json.optLong("notified");
            state.latestEventTime = json.optLong("eventTime");
            JSONArray list = json.getJSONArray("retired");
            for (int i = 0; i < Math.min(RETIRED_LIMIT, list.length()); i++) state.retired.add(list.getString(i));
        } catch (JSONException e) {
            return new ChannelReplay();
        }
        return state;
    }

    String serialize() {
        try {
            return new JSONObject().put("storeId", storeId).put("seen", seen).put("notified", notified)
                    .put("eventTime", latestEventTime).put("retired", new JSONArray(retired)).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    boolean shouldNotify(ChannelDoorbell bell) {
        if (!bell.storeId.equals(storeId)) {
            if (retired.contains(bell.storeId) || bell.createdAt < latestEventTime) return false;
            changeStore(bell.storeId);
        }
        latestEventTime = Math.max(latestEventTime, bell.createdAt);
        return bell.seq > seen && bell.seq > notified;
    }

    void recordNotification(long seq) {
        notified = Math.max(notified, seq);
    }

    void setSeen(String id, long seq) {
        if (retired.contains(id)) return;
        if (!id.equals(storeId)) changeStore(id);
        seen = Math.max(seen, seq);
    }

    private void changeStore(String id) {
        if (storeId != null) {
            retired.addLast(storeId);
            if (retired.size() > RETIRED_LIMIT) retired.removeFirst();
        }
        storeId = id;
        seen = 0;
        notified = 0;
    }
}
