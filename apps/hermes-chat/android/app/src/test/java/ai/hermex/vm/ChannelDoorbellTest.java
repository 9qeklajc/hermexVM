package ai.hermex.vm;

import static org.junit.Assert.*;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class ChannelDoorbellTest {
    private final JSONObject frames = Nip44Test.fixture("channel-doorbells.json");
    private final String bridge = frames.optString("bridgePubkey");
    private final String client = frames.optString("clientPubkey");
    private final byte[] key = Nip44Test.hex(frames.optString("key"));
    private final long now = frames.optLong("now");

    @Test public void requiresAddressedAuthenticatedUnexpiredDoorbellAndStrictSequence() throws Exception {
        JSONArray frame = frames.getJSONArray("first");
        ChannelDoorbell bell = parse(frame.toString());
        assertNotNull(bell);
        assertEquals("a", bell.storeId);
        assertEquals(7, bell.seq);
        assertEquals("Build ready", bell.title);
        assertEquals("The tests passed. 🧪", bell.body);
        assertNull(parse(frames.getJSONArray("invalid").toString()));
        assertNull(ChannelDoorbell.parse(frame.toString(), client, client, key, now));
        assertNull(ChannelDoorbell.parse(frame.toString(), bridge, bridge, key, now));
        assertNull(ChannelDoorbell.parse(frame.toString(), bridge, client, new byte[32], now));
        assertNull(ChannelDoorbell.parse(frame.toString(), bridge, client, key, now + 31L * 86400));
        frame.put(1, "unrelated-subscription");
        assertNull(parse(frame.toString()));
        assertNull(parse("[".repeat(10_000) + "]".repeat(10_000)));
        assertNull(parse("[".repeat(30_000)));
    }

    @Test public void persistsSeenAndNotifiedAndRejectsRetiredStoreReplays() throws Exception {
        ChannelDoorbell first = parse(frames.getJSONArray("first").toString());
        ChannelDoorbell missed = parse(frames.getJSONArray("missed").toString());
        ChannelDoorbell reset = parse(frames.getJSONArray("reset").toString());
        ChannelReplay state = ChannelReplay.restore(null);
        state.setSeen("a", 7);
        state.setSeen("a", 2);
        assertFalse(state.shouldNotify(first));
        assertTrue(state.shouldNotify(missed));
        state.recordNotification(missed.seq);
        state = ChannelReplay.restore(state.serialize());
        assertFalse(state.shouldNotify(missed));
        assertTrue(state.shouldNotify(reset));
        state.recordNotification(reset.seq);
        state = ChannelReplay.restore(state.serialize());
        state.setSeen("a", 9);
        assertFalse(state.shouldNotify(missed));
        assertFalse(state.shouldNotify(reset));
    }

    private ChannelDoorbell parse(String frame) {
        return ChannelDoorbell.parse(frame, bridge, client, key, now);
    }
}
