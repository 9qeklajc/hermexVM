package ai.hermex.vm;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.security.GeneralSecurityException;

final class ChannelDoorbell {
    static final int MAX_FRAME_CHARS = 24 * 1024;
    static final long MAX_SEQ = 9_007_199_254_740_991L;
    static final String MAIN_CHANNEL = "phone";
    /** HERMES_CHANNEL_REQUEST_NOTICE of the protocol. It only leads to a look at the bridge. */
    static final String REQUEST_NOTICE = "Hermes needs your answer. Open the app to see it.";
    private static final String SUBSCRIPTION = "hermex-channel";
    /** After a time offline, the latest doorbell of this many channels, or fewer if some rang repeatedly. */
    static final int STORED_DOORBELLS = 20;
    final String storeId;
    final long seq;
    final String channel;
    final String title;
    final String body;

    private ChannelDoorbell(String storeId, long seq, String channel, String title, String body) {
        this.storeId = storeId;
        this.seq = seq;
        this.channel = channel;
        this.title = title;
        this.body = body;
    }

    boolean isRequest() { return REQUEST_NOTICE.equals(body); }

    static String request(String bridge, String client) {
        try {
            JSONObject filter = new JSONObject()
                    .put("kinds", new JSONArray().put(1059))
                    .put("authors", new JSONArray().put(bridge))
                    .put("#p", new JSONArray().put(client))
                    .put("limit", STORED_DOORBELLS);
            return new JSONArray().put("REQ").put(SUBSCRIPTION).put(filter).toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    static boolean endOfStoredEvents(String frame) {
        if (frame.length() > 128 || !boundedNesting(frame)) return false;
        try {
            JSONArray message = new JSONArray(frame);
            return message.length() == 2 && "EOSE".equals(message.get(0)) && SUBSCRIPTION.equals(message.get(1));
        } catch (JSONException e) {
            return false;
        }
    }

    static ChannelDoorbell parse(String frame, String bridge, String client, byte[] key) {
        if (frame.length() > MAX_FRAME_CHARS || !boundedNesting(frame)) return null;
        try {
            JSONArray message = new JSONArray(frame);
            if (message.length() != 3 || !"EVENT".equals(message.get(0)) || !SUBSCRIPTION.equals(message.get(1))) return null;
            JSONObject event = message.getJSONObject(2);
            if (integer(event.get("kind")) != 1059 || !bridge.equals(event.get("pubkey"))
                    || !event.getString("id").matches("[0-9a-f]{64}")
                    || !event.getString("sig").matches("[0-9a-f]{128}")) return null;
            JSONArray tags = event.getJSONArray("tags");
            boolean addressed = false;
            for (int i = 0; i < tags.length(); i++) {
                JSONArray tag = tags.optJSONArray(i);
                if (tag == null || tag.length() < 2) continue;
                if ("p".equals(tag.get(0)) && client.equals(tag.get(1))) addressed = true;
            }
            if (!addressed) return null;

            // The NIP-44 conversation key authenticates the content independently of the relay.
            String plaintext = Nip44.decrypt(event.getString("content"), key);
            if (!boundedNesting(plaintext)) return null;
            JSONObject content = new JSONObject(plaintext);
            String storeId = string(content, "storeId");
            long seq = integer(content.get("seq"));
            if (!"hermex.channel".equals(content.get("type")) || !validStoreId(storeId) || seq <= 0 || seq > MAX_SEQ) return null;
            // Older bridges only have the main channel and do not name it.
            String channel = content.has("channel") ? string(content, "channel") : MAIN_CHANNEL;
            if (!validChannel(channel)) return null;
            return new ChannelDoorbell(storeId, seq, channel, truncate(string(content, "title"), 256), truncate(string(content, "body"), 4096));
        } catch (JSONException | GeneralSecurityException | IllegalArgumentException e) {
            return null;
        }
    }

    // A length limit alone still allows deeply nested JSON to overflow the Android parser.
    private static boolean boundedNesting(String json) {
        boolean quoted = false;
        int depth = 0;
        for (int i = 0; i < json.length(); i++) {
            char ch = json.charAt(i);
            if (quoted) {
                if (ch == '\\') i++;
                else if (ch == '"') quoted = false;
            } else if (ch == '"') {
                quoted = true;
            } else if (ch == '/' || ch == '#' || ch == '\'' || ch == ';' || ch == '=') {
                return false;
            } else if (ch == '{' || ch == '[') {
                if (++depth > 8) return false;
            } else if (ch == '}' || ch == ']') {
                if (--depth < 0) return false;
            }
        }
        return depth == 0 && !quoted;
    }

    static boolean validChannel(String id) {
        return id != null && id.matches("[a-z0-9][a-z0-9-]{0,31}");
    }

    static boolean validStoreId(String id) {
        return id != null && !id.isEmpty() && id.length() <= 128;
    }

    private static long integer(Object value) {
        if (!(value instanceof Integer) && !(value instanceof Long)) throw new IllegalArgumentException();
        return ((Number) value).longValue();
    }

    private static String string(JSONObject object, String field) throws JSONException {
        Object value = object.get(field);
        if (!(value instanceof String)) throw new IllegalArgumentException();
        return (String) value;
    }

    private static String truncate(String value, int length) {
        if (value.length() <= length) return value;
        if (Character.isHighSurrogate(value.charAt(length - 1))) length--;
        return value.substring(0, length);
    }
}
