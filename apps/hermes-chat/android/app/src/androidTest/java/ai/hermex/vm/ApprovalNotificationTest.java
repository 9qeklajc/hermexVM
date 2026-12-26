package ai.hermex.vm;

import static org.junit.Assert.*;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.UiAutomation;
import android.content.Context;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Collections;
import java.util.function.Predicate;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The service and its notifications on a device without an account in the app, so
 * that no answer can be sent anywhere. All data is invented; use an empty device,
 * because it clears the channel state and sets and removes a screen lock.
 */
@RunWith(AndroidJUnit4.class)
public class ApprovalNotificationTest {
    private static final String BRIDGE = String.join("", Collections.nCopies(64, "a"));
    private static final String CLIENT = String.join("", Collections.nCopies(64, "b"));
    private static final long WAIT = 120_000;
    private final UiAutomation device = InstrumentationRegistry.getInstrumentation().getUiAutomation();
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final NotificationManager manager = context.getSystemService(NotificationManager.class);

    @Before public void setUp() throws Exception {
        if (Build.VERSION.SDK_INT >= 33) device.grantRuntimePermission(context.getPackageName(), "android.permission.POST_NOTIFICATIONS");
        shell("input keyevent WAKEUP");
        shell("wm dismiss-keyguard");
        until("unlocked", () -> !context.getSystemService(KeyguardManager.class).isKeyguardLocked());
        ChannelState.forget(context, null, null);
        account(CLIENT);
        until("service", () -> ChannelService.showApproval(approval("probe", "ls", 60_000)));
        ChannelService.settleApprovals(context, Collections.singletonList("probe"));
        gone("probe");
    }

    @After public void tearDown() throws Exception {
        ChannelState.forget(context, null, null);
        ChannelService.stop(context);
    }

    private void account(String client) throws Exception {
        ChannelState state = ChannelState.fromJson(new JSONObject().put("bridgePubkey", BRIDGE).put("clientPubkey", client)
                .put("conversationKey", BRIDGE).put("relays", new JSONArray().put("ws://127.0.0.1:9")));
        ChannelState.save(context, state, null, 0, Collections.emptyMap());
        until("start", () -> ChannelService.requestStart(context));
    }

    private static JSONObject notice(String id, String body, long left) throws Exception {
        return new JSONObject().put("requestId", id).put("from", "Garden").put("body", body).put("remainingMs", left)
                .put("source", new JSONObject().put("agentId", "default").put("chatId", "chat-1")).put("later", false);
    }

    private static Approval approval(String id, String body, long left) throws Exception {
        return Approval.parse(BRIDGE, CLIENT, notice(id, body, left), SystemClock.elapsedRealtime());
    }

    private interface Check { boolean ok() throws Exception; }

    private static void until(String label, Check check) throws Exception {
        long end = SystemClock.elapsedRealtime() + WAIT;
        while (!check.ok()) {
            if (SystemClock.elapsedRealtime() > end) fail("Timed out: " + label);
            SystemClock.sleep(100);
        }
    }

    private Notification shown(String id) {
        for (StatusBarNotification item : manager.getActiveNotifications()) {
            if (Approval.tag(id).equals(item.getTag())) return item.getNotification();
        }
        return null;
    }

    private Notification shown(String id, Predicate<Notification> as) throws Exception {
        until(id, () -> shown(id) != null && as.test(shown(id)));
        return shown(id);
    }

    private void gone(String id) throws Exception { until(id + " gone", () -> shown(id) == null); }

    private static String text(Notification notification) {
        return String.valueOf(notification.extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
    }

    private static int buttons(Notification notification) { return notification.actions == null ? 0 : notification.actions.length; }

    private String shell(String command) throws Exception {
        try (ParcelFileDescriptor out = device.executeShellCommand(command);
             InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(out)) {
            ByteArrayOutputStream text = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int count; (count = in.read(buffer)) > 0;) text.write(buffer, 0, count);
            return text.toString();
        }
    }

    @Test public void showsTheWholeCommandWithTwoAnswersAndTheApp() throws Exception {
        ChannelService.showApproval(approval("a", "rm -rf build", 60_000));
        Notification shown = shown("a", (item) -> buttons(item) == 3);
        assertEquals(context.getString(R.string.approval_once), shown.actions[0].title);
        assertEquals(context.getString(R.string.approval_deny), shown.actions[1].title);
        assertEquals(context.getString(R.string.approval_review), shown.actions[2].title);
        assertEquals("rm -rf build", text(shown));
        assertEquals(Notification.VISIBILITY_PRIVATE, shown.visibility);
        assertNotNull(shown.publicVersion);
        assertFalse(shown.publicVersion.extras.toString().contains("rm -rf"));
        assertEquals("Hermes", String.valueOf(shown.publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE)));
        assertEquals(0, buttons(shown.publicVersion));
        assertTrue((shown.flags & Notification.FLAG_LOCAL_ONLY) != 0);
        for (Notification.Action action : shown.actions) assertNull(action.getRemoteInputs());
        if (Build.VERSION.SDK_INT >= 31) {
            assertTrue(shown.actions[0].isAuthenticationRequired());
            assertTrue(shown.actions[1].isAuthenticationRequired());
            assertTrue(shown.actions[0].actionIntent.isImmutable());
            assertTrue(shown.actions[0].actionIntent.isForegroundService());
        }
        if (Build.VERSION.SDK_INT >= 26) assertTrue(shown.getTimeoutAfter() > 0 && shown.getTimeoutAfter() <= 65_000);
    }

    @Test public void offersOnlyTheAppForAReview() throws Exception {
        JSONObject secret = notice("a", "", 60_000).put("review", "secret");
        ChannelService.showApproval(Approval.parse(BRIDGE, CLIENT, secret, SystemClock.elapsedRealtime()));
        Notification shown = shown("a", (item) -> buttons(item) == 1);
        assertEquals(context.getString(R.string.approval_review), shown.actions[0].title);
        assertEquals(context.getString(R.string.approval_secret), text(shown));
    }

    @Test public void aTapConcernsItsOwnRequestAndSaysThatNothingWasSent() throws Exception {
        ChannelService.showApproval(approval("a", "rm a", 280_000));
        ChannelService.showApproval(approval("b", "rm b", 280_000));
        shown("a", (item) -> buttons(item) == 3);
        PendingIntent deny = shown("b", (item) -> buttons(item) == 3).actions[1].actionIntent;
        deny.send();
        shown("b", (item) -> buttons(item) == 0 && text(item).equals(context.getString(R.string.approval_sending_deny)));
        try {
            deny.send();
            fail("One button works once");
        } catch (PendingIntent.CanceledException expected) {
            // As it should be.
        }
        // There is no account in the app, so the answer never leaves the phone.
        Notification again = shown("b", (item) -> buttons(item) == 3);
        assertTrue(text(again).startsWith(context.getString(R.string.approval_unsent)));
        assertTrue(text(again).endsWith("rm b"));
        assertFalse(ChannelState.claims(context).claimed(approval("b", "rm b", 1).claim()));
        assertEquals("rm a", text(shown("a")));
    }

    @Test public void endsWithItsTime() throws Exception {
        ChannelService.showApproval(approval("a", "rm a", 8_000));
        shown("a", (item) -> buttons(item) == 3);
        Notification late = shown("a", (item) -> buttons(item) == 0);
        assertEquals(context.getString(R.string.approval_expired), text(late));
    }

    @Test public void leavesWithTheRequestAndWithTheAccount() throws Exception {
        ChannelService.showApproval(approval("a", "rm a", 280_000));
        PendingIntent once = shown("a", (item) -> buttons(item) == 3).actions[0].actionIntent;
        ChannelService.settleApprovals(context, Collections.singletonList("a"));
        gone("a");
        try {
            once.send();
            fail("A button that somebody kept must not work");
        } catch (PendingIntent.CanceledException expected) {
            // As it should be.
        }

        ChannelService.showApproval(approval("b", "rm b", 280_000));
        shown("b", (item) -> buttons(item) == 3);
        account(BRIDGE); // Another client key.
        gone("b");

        account(CLIENT);
        ChannelService.showApproval(approval("c", "rm c", 280_000));
        shown("c", (item) -> buttons(item) == 3);
        ChannelState.forget(context, null, null); // As ChannelPlugin does on a logout.
        ChannelService.stop(context);
        gone("c");
        SystemClock.sleep(3_000);
        assertNull(shown("c"));
    }

    @Test public void saysNothingWhileThePhoneIsLocked() throws Exception {
        ChannelService.showApproval(approval("a", "rm a", 280_000));
        PendingIntent once = shown("a", (item) -> buttons(item) == 3).actions[0].actionIntent;
        shell("locksettings set-pin 1234");
        try {
            shell("input keyevent SLEEP");
            SystemClock.sleep(3_000);
            shell("input keyevent WAKEUP");
            Notification hidden = shown("a", (item) -> buttons(item) == 0);
            assertEquals(context.getString(R.string.approval_locked), text(hidden));
            assertEquals("Hermes", String.valueOf(hidden.extras.getCharSequence(Notification.EXTRA_TITLE)));
            once.send(); // As an app with access to notifications could.
            SystemClock.sleep(3_000);
            assertEquals(context.getString(R.string.approval_locked), text(shown("a")));
            assertFalse(ChannelState.claims(context).claimed(approval("a", "rm a", 1).claim()));
        } finally {
            shell("locksettings clear --old 1234");
            shell("wm dismiss-keyguard");
        }
        shown("a", (item) -> buttons(item) == 3);
    }
}
