package ai.hermex.vm;

import static org.junit.Assert.*;

import ai.hermex.vm.ChannelReplay.Alert;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class ChannelDoorbellTest {
    private final JSONObject frames = Nip44Test.fixture("channel-doorbells.json");
    private final String bridge = frames.optString("bridgePubkey");
    private final String client = frames.optString("clientPubkey");
    private final byte[] key = Nip44Test.hex(frames.optString("key"));

    @Test public void requiresAddressedAuthenticatedDoorbellAndStrictSequence() throws Exception {
        JSONArray frame = frames.getJSONArray("first");
        ChannelDoorbell bell = parse(frame.toString());
        assertNotNull(bell);
        assertEquals("a", bell.storeId);
        assertEquals(7, bell.seq);
        assertEquals("Build ready", bell.title);
        assertEquals("The tests passed. 🧪", bell.body);
        assertNull(parse(frames.getJSONArray("invalid").toString()));
        assertNull(ChannelDoorbell.parse(frame.toString(), client, client, key));
        assertNull(ChannelDoorbell.parse(frame.toString(), bridge, bridge, key));
        assertNull(ChannelDoorbell.parse(frame.toString(), bridge, client, new byte[32]));
        frame.put(1, "unrelated-subscription");
        assertNull(parse(frame.toString()));
        assertNull(parse("[".repeat(10_000) + "]".repeat(10_000)));
        assertNull(parse("[".repeat(30_000)));
    }

    @Test public void persistsSeenAndNotifiedAcrossRestart() throws Exception {
        ChannelDoorbell first = bell("first"); // store a, seq 7
        ChannelDoorbell missed = bell("missed"); // store a, seq 8
        ChannelReplay state = ChannelReplay.restore(null);
        state.setSeen("a", 7);
        state.setSeen("a", 2);
        assertEquals(Alert.NONE, state.alert(first));
        state = ring(state, missed, Alert.MESSAGE);
        assertEquals(Alert.NONE, state.alert(missed));
    }

    @Test public void firstStoreIsProvisionalUntilSyncDecides() throws Exception {
        ChannelReplay state = ring(ChannelReplay.restore(null), bell("first"), Alert.MESSAGE);
        assertEquals(Alert.NONE, state.alert(bell("first")));
        assertEquals(Alert.SYNC_HINT, state.alert(bell("reset")));
        // Confirming the provisional store keeps what already rang.
        state.setSeen("a", 0);
        assertEquals(Alert.NONE, state.alert(bell("first")));
        assertEquals(Alert.MESSAGE, state.alert(bell("missed")));
    }

    @Test public void unknownStoreHintsOnceAndNeverTouchesTheSyncedStore() throws Exception {
        ChannelDoorbell current = bell("reset"); // store b, seq 1
        ChannelReplay state = ChannelReplay.restore(null);
        state.setSeen("b", 0);
        state = ring(state, bell("first"), Alert.SYNC_HINT);
        assertEquals(Alert.NONE, state.alert(bell("first")));
        assertEquals(Alert.NONE, state.alert(bell("missed")));
        state = ring(state, current, Alert.MESSAGE);
        assertEquals(Alert.NONE, state.alert(current));
        state.setSeen("b", 1);
        assertEquals(Alert.NONE, state.alert(bell("missed")));

        // Sync may switch to any store, including one that was replaced before.
        state.setSeen("a", 7);
        assertEquals(Alert.NONE, state.alert(bell("first")));
        state = ring(state, bell("missed"), Alert.MESSAGE);
        assertEquals(Alert.SYNC_HINT, state.alert(current));
        state.setSeen("b", 0);
        assertEquals(Alert.MESSAGE, state.alert(current));
    }

    /** Alert, record it and restart the process. */
    private static ChannelReplay ring(ChannelReplay state, ChannelDoorbell bell, Alert expected) {
        assertEquals(expected, state.alert(bell));
        state.recordNotification(bell, expected);
        return ChannelReplay.restore(state.serialize());
    }

    private ChannelDoorbell bell(String name) throws Exception {
        return parse(frames.getJSONArray(name).toString());
    }

    private ChannelDoorbell parse(String frame) {
        return ChannelDoorbell.parse(frame, bridge, client, key);
    }
}
