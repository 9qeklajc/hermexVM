package ai.hermex.vm;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;

public class ApprovalDeskTest {
    private static final long NOW = 1_000_000;
    private static final String BRIDGE = "aa";
    private static final String CLIENT = "bb";

    private final Set<String> stored = new HashSet<>();
    private final List<String> screen = new ArrayList<>();
    private boolean disk = true;
    private ApprovalDesk desk;

    private ApprovalDesk start() {
        ApprovalDesk desk = new ApprovalDesk(new ApprovalDesk.Claims() {
            @Override public boolean claimed(String key) { return stored.contains(key); }
            @Override public boolean claim(String key) { return disk && stored.add(key); }
            @Override public void release(String key) { stored.remove(key); }
        }, new ApprovalDesk.Screen() {
            @Override public void show(Approval approval, ApprovalDesk.Phase phase, String choice, boolean alert) {
                screen.add(approval.id + " " + phase + (choice == null ? "" : " " + choice) + (alert ? " alert" : ""));
            }
            @Override public void dismiss(String id) { screen.add(id + " gone"); }
            @Override public void end(Approval approval, ApprovalDesk.End end, String choice) { screen.add(approval.id + " " + end); }
        });
        desk.account(BRIDGE, CLIENT);
        return desk;
    }

    @Before public void setUp() { desk = start(); }

    private static JSONObject notice(String id) throws Exception {
        return new JSONObject().put("requestId", id).put("source", new JSONObject().put("channel", "garden"))
                .put("from", "Garden").put("body", "rm " + id).put("why", "deletes").put("remainingMs", 60_000).put("later", false);
    }

    private static Approval approval(String id) throws Exception { return Approval.parse(BRIDGE, CLIENT, notice(id), NOW); }

    private void expect(String... lines) {
        assertEquals(Arrays.asList(lines), screen);
        screen.clear();
    }

    @Test public void answersOnlyTheTappedOneOfSeveral() throws Exception {
        desk.channels(Arrays.asList(approval("a"), approval("b"), approval("c")), NOW);
        expect("a READY", "b READY", "c READY");
        assertTrue(desk.tap(approval("b"), "deny", false, NOW + 1));
        assertTrue(desk.tap(approval("c"), "once", false, NOW + 2));
        expect("b SENDING deny", "c SENDING once");
        desk.result("c", "accepted", NOW + 3);
        desk.result("b", "closed", NOW + 4);
        expect("c ACCEPTED", "b CLOSED");
        assertEquals(Collections.singletonList("a"), desk.ids());
    }

    @Test public void sendsAtMostOnceEvenAfterARestart() throws Exception {
        desk.add(approval("a"), NOW, false);
        assertTrue(desk.tap(approval("a"), "once", false, NOW));
        assertFalse(desk.tap(approval("a"), "once", false, NOW));
        assertFalse(desk.tap(approval("a"), "deny", false, NOW));
        screen.clear();

        desk = start(); // The process ended while it was sending.
        assertFalse(desk.tap(approval("a"), "deny", false, NOW + 1));
        expect("a UNCONFIRMED");
        desk = start();
        desk.channels(Collections.singletonList(approval("a")), NOW + 2);
        expect("a UNCONFIRMED");
    }

    @Test public void aTapCanStartTheProcess() throws Exception {
        assertTrue(desk.tap(approval("a"), "once", false, NOW));
        expect("a SENDING once");
        desk.result("a", "accepted", NOW);
        expect("a ACCEPTED");
    }

    @Test public void sendsNothingItCouldNotRecord() throws Exception {
        disk = false;
        desk.add(approval("a"), NOW, false);
        assertFalse(desk.tap(approval("a"), "once", false, NOW));
        expect("a READY", "a UNCONFIRMED");
    }

    @Test public void takesNoOtherChoice() throws Exception {
        desk.add(approval("a"), NOW, false);
        for (String choice : new String[] {"always", "session", "", null, "ONCE"}) {
            assertFalse(desk.tap(approval("a"), choice, false, NOW));
        }
        expect("a READY");
        assertTrue(stored.isEmpty());
    }

    @Test public void needsAnUnlockedPhone() throws Exception {
        desk.add(approval("a"), NOW, false);
        assertFalse(desk.tap(approval("a"), "once", true, NOW));
        assertTrue(stored.isEmpty());
        assertTrue(desk.tap(approval("a"), "once", false, NOW));
        expect("a READY", "a READY", "a SENDING once");
    }

    @Test public void expiresWithoutAnAnswer() throws Exception {
        JSONObject open = notice("b").put("later", true);
        desk.add(approval("a"), NOW, true);
        desk.add(Approval.parse(BRIDGE, CLIENT, open, NOW), NOW, false);
        assertEquals(NOW + 60_000, desk.nextDeadline());
        desk.expire(NOW + 59_999);
        expect("a READY alert", "b READY");
        desk.expire(NOW + 60_000);
        expect("a EXPIRED", "b LATER");
        assertTrue(desk.isEmpty());

        assertFalse(desk.tap(approval("a"), "once", false, NOW + 60_000));
        expect("a EXPIRED");
        assertFalse(desk.add(approval("a"), NOW + 60_000, false));
        assertTrue(stored.isEmpty());
    }

    @Test public void readingAgainDoesNotExtendTheTime() throws Exception {
        desk.add(approval("a"), NOW, false);
        desk.add(Approval.parse(BRIDGE, CLIENT, notice("a"), NOW + 30_000), NOW + 30_000, false);
        assertEquals(NOW + 60_000, desk.nextDeadline());
        expect("a READY");
    }

    @Test public void neverLastsLongerThanFiveMinutes() throws Exception {
        Approval approval = Approval.parse(BRIDGE, CLIENT, notice("a").put("remainingMs", Long.MAX_VALUE), NOW);
        assertEquals(NOW + 300_000, approval.deadline);
        assertNull(Approval.parse(BRIDGE, CLIENT, notice("a").put("remainingMs", 0), NOW));
    }

    @Test public void dismissesWhatWasAnsweredElsewhere() throws Exception {
        desk.channels(Arrays.asList(approval("a"), approval("b"), approval("c")), NOW);
        desk.add(chat("chat"), NOW, true);
        desk.tap(approval("c"), "once", false, NOW);
        screen.clear();
        desk.channels(Collections.singletonList(approval("a")), NOW + 1);
        expect("b gone"); // Not the chat, which is no channel, nor the one being sent.
        desk.settle("a");
        desk.settle("c");
        desk.settle("chat");
        expect("a gone", "chat gone");
        desk.result("c", "closed", NOW + 2);
        expect("c CLOSED");
        assertFalse(desk.hasChannels());
    }

    private static Approval chat(String id) throws Exception {
        return Approval.parse(BRIDGE, CLIENT, notice(id).put("source", new JSONObject().put("agentId", "default").put("chatId", "1")), NOW);
    }

    @Test public void forgetsEverythingOfAnotherAccount() throws Exception {
        desk.add(approval("a"), NOW, false);
        assertTrue(desk.tap(approval("a"), "once", false, NOW));
        desk.add(approval("b"), NOW, false);
        screen.clear();
        desk.account(BRIDGE, "other");
        expect("a gone", "b gone");
        desk.result("a", "accepted", NOW);
        assertFalse(desk.tap(approval("b"), "once", false, NOW));
        expect("b gone");
        assertFalse(desk.add(approval("b"), NOW, false));
        assertTrue(desk.isEmpty());
    }

    @Test public void offersAnotherTapOnlyIfNothingWasSent() throws Exception {
        desk.add(approval("a"), NOW, false);
        desk.tap(approval("a"), "once", false, NOW);
        desk.result("a", "unsent", NOW + 1);
        expect("a READY", "a SENDING once", "a UNSENT");
        assertTrue(desk.tap(approval("a"), "deny", false, NOW + 2));
        desk.result("a", "unconfirmed", NOW + 3);
        expect("a SENDING deny", "a UNCONFIRMED");
        assertFalse(desk.tap(approval("a"), "deny", false, NOW + 4));
        expect("a UNCONFIRMED");
        desk.expire(NOW + 60_000);
        expect(); // "Not known" stays true after the time is over.

        desk.add(approval("b"), NOW, false);
        desk.tap(approval("b"), "once", false, NOW);
        screen.clear();
        desk.result("b", "unsent", NOW + 60_000);
        expect("b EXPIRED");
    }

    @Test public void doesNotClaimToKnowWhenThePageIsGone() throws Exception {
        desk.add(approval("a"), NOW, false);
        desk.add(approval("b"), NOW, false);
        desk.tap(approval("a"), "once", false, NOW);
        screen.clear();
        desk.interrupted();
        expect("a UNCONFIRMED");
        desk.tap(approval("b"), "once", false, NOW);
        screen.clear();
        desk.expire(NOW + ApprovalDesk.SENDING_MILLIS - 1);
        expect();
        desk.expire(NOW + ApprovalDesk.SENDING_MILLIS);
        expect("b UNCONFIRMED");
    }

    @Test public void refusesAReviewOrAnotherText() throws Exception {
        JSONObject secret = notice("a").put("body", "").put("review", "secret");
        Approval review = Approval.parse(BRIDGE, CLIENT, secret, NOW);
        desk.add(review, NOW, false);
        assertFalse(desk.tap(review, "once", false, NOW));
        assertFalse(desk.tap(approval("a"), "once", false, NOW));
        expect("a REVIEW", "a REVIEW", "a REVIEW");

        desk.add(approval("b"), NOW, false);
        Approval other = Approval.parse(BRIDGE, CLIENT, notice("b").put("body", "rm -rf ~"), NOW);
        assertFalse(desk.tap(other, "once", false, NOW));
        expect("b READY", "b READY");
        assertFalse(desk.add(other, NOW, false));
        expect("b CHANGED");
        assertTrue(stored.isEmpty());
    }

    @Test public void drawsAgainWhenThePhoneIsLocked() throws Exception {
        desk.add(approval("a"), NOW, true);
        desk.add(approval("b"), NOW, false);
        desk.tap(approval("b"), "deny", false, NOW);
        screen.clear();
        desk.redraw();
        expect("a READY", "b SENDING deny");
    }

    @Test public void survivesTheNotificationUnchanged() throws Exception {
        Approval shown = approval("a");
        Approval restored = Approval.restore(shown.serialize());
        assertTrue(shown.shows(restored));
        assertEquals(shown.deadline, restored.deadline);
        JSONObject page = new JSONObject(restored.notice(NOW + 10_000));
        assertEquals(50_000, page.getLong("remainingMs"));
        assertEquals("rm a", page.getString("body"));
        assertEquals("approval:a", Approval.tag("a"));
        assertFalse(ChannelDoorbell.validChannel(Approval.tag("a")));
    }

    @Test public void rejectsWhatIsNotANotice() throws Exception {
        assertNull(Approval.restore(null));
        assertNull(Approval.restore("{}"));
        assertNull(Approval.parse(BRIDGE, CLIENT, new JSONObject(), NOW));
        assertNull(Approval.parse(BRIDGE, CLIENT, notice(""), NOW));
        assertNull(Approval.parse(BRIDGE, CLIENT, notice("a").put("source", new JSONObject()), NOW));
        assertNull(Approval.parse(BRIDGE, CLIENT, notice("a").put("source", new JSONObject().put("channel", "../x")), NOW));
        assertNull(Approval.parse(BRIDGE, CLIENT, notice(String.join("", Collections.nCopies(257, "a"))), NOW));
        // Without a text there is nothing one tap could mean.
        assertEquals("hidden", Approval.parse(BRIDGE, CLIENT, notice("a").put("body", " "), NOW).review);
    }
}
