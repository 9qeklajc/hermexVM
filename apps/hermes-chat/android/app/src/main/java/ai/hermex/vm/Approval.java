package ai.hermex.vm;

import java.util.Objects;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * One approval as its notification shows it, for one account, request and chat.
 * It never changes; the page that sends an answer compares it with the bridge.
 */
final class Approval {
    static final long ONE_TAP_MILLIS = 5 * 60_000L;
    static final String ONCE = "once";
    static final String DENY = "deny";
    private static final int MAX_CHARS = 8 * 1024;

    final String bridge;
    final String client;
    final String id;
    /** The channel, or null for an agent chat. */
    final String channel;
    final String from;
    final String body;
    final String why;
    /** Why it has no buttons, or null. */
    final String review;
    /** In the time since the phone started, which nobody can set. */
    final long deadline;
    /** Whether the request stays open after the deadline of its buttons. */
    final boolean later;
    private final String notice;

    private Approval(String bridge, String client, JSONObject json, long deadline) throws JSONException {
        this.bridge = bridge;
        this.client = client;
        this.deadline = deadline;
        id = json.getString("requestId");
        JSONObject source = json.getJSONObject("source");
        channel = source.has("channel") ? source.getString("channel") : null;
        if (channel == null) {
            source.getString("agentId");
            source.getString("chatId");
        } else if (!ChannelDoorbell.validChannel(channel)) {
            throw new IllegalArgumentException();
        }
        from = json.getString("from");
        body = json.getString("body");
        why = json.optString("why", "");
        String reason = json.optString("review", "");
        review = !reason.isEmpty() ? reason : body.trim().isEmpty() ? "hidden" : null;
        later = json.optBoolean("later");
        notice = json.toString();
        if (id.isEmpty() || id.length() > 256 || notice.length() > MAX_CHARS) throw new IllegalArgumentException();
    }

    /** Null if it is not a valid notice, or its time is over. */
    static Approval parse(String bridge, String client, JSONObject json, long now) {
        try {
            long left = Math.min(ONE_TAP_MILLIS, json.getLong("remainingMs"));
            return left <= 0 ? null : new Approval(bridge, client, new JSONObject(json.toString()), now + left);
        } catch (JSONException | IllegalArgumentException e) {
            return null;
        }
    }

    String serialize() {
        try {
            return new JSONObject().put("bridge", bridge).put("client", client).put("deadline", deadline)
                    .put("notice", new JSONObject(notice)).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    static Approval restore(String data) {
        if (data == null) return null;
        try {
            JSONObject json = new JSONObject(data);
            return new Approval(json.getString("bridge"), json.getString("client"), json.getJSONObject("notice"), json.getLong("deadline"));
        } catch (JSONException | IllegalArgumentException e) {
            return null;
        }
    }

    /** For the page, with the time that is left now. */
    String notice(long now) {
        try {
            return new JSONObject(notice).put("remainingMs", deadline - now).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    boolean belongsTo(String bridge, String client) {
        return this.bridge.equals(bridge) && this.client.equals(client);
    }

    /** The same request with the same text, whenever it was read. */
    boolean shows(Approval other) {
        return belongsTo(other.bridge, other.client) && id.equals(other.id) && Objects.equals(channel, other.channel)
                && from.equals(other.from) && body.equals(other.body) && why.equals(other.why)
                && Objects.equals(review, other.review);
    }

    /** One tap needs one notification for this request only. */
    static String tag(String id) { return "approval:" + id; }
    String claim() { return bridge + ":" + client + ":" + id; }
}
