package ai.hermex.vm;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import java.util.ArrayList;
import java.util.List;

/**
 * Draws approvals. While the phone is locked a notification says only that Hermes
 * waits, whatever the lock screen settings allow, and it has no buttons.
 */
final class ApprovalNotices implements ApprovalDesk.Screen {
    private static final String CHANNEL = "channel-approvals";
    private static final String APPROVAL = "approval";
    /** The buttons end by themselves shortly after the service would say so. */
    private static final long GRACE_MILLIS = 5_000L;
    private static final long DAY_MILLIS = 24 * 60 * 60_000L;
    /** Above this the text of an open notification may be cut. */
    private static final float MAX_FONT_SCALE = 1.3f;
    private static final int ONE_LINE = 34;

    private final Context context;
    private final KeyguardManager keyguard;
    private boolean drawnLocked;

    ApprovalNotices(Context context) {
        this.context = context;
        keyguard = context.getSystemService(KeyguardManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // Not high: a banner could show buttons beside a command that is cut off.
            context.getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel(
                    CHANNEL, context.getString(R.string.approval_channel), NotificationManager.IMPORTANCE_DEFAULT));
        }
    }

    /** The user turned off approvals, but not the channel's messages. */
    boolean blocked() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        NotificationChannel channel = context.getSystemService(NotificationManager.class).getNotificationChannel(CHANNEL);
        return channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE;
    }

    boolean lockChanged() { return locked() != drawnLocked; }
    boolean locked() { return keyguard == null || keyguard.isKeyguardLocked(); }

    /** What an earlier process left in the notification shade. */
    List<Approval> shown() {
        List<Approval> shown = new ArrayList<>();
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (StatusBarNotification item : manager.getActiveNotifications()) {
            Approval approval = Approval.restore(item.getNotification().extras.getString(APPROVAL));
            if (approval != null) shown.add(approval);
        }
        return shown;
    }

    @Override public void show(Approval approval, ApprovalDesk.Phase phase, String choice, boolean alert) {
        boolean locked = drawnLocked = locked();
        boolean fits = context.getResources().getConfiguration().fontScale <= MAX_FONT_SCALE;
        boolean buttons = !locked && fits && approval.review == null
                && (phase == ApprovalDesk.Phase.READY || phase == ApprovalDesk.Phase.UNSENT);
        String status = status(phase, choice);
        String text = locked ? context.getString(R.string.approval_locked)
                : status != null ? status
                : approval.review != null || !fits ? context.getString(reason(fits ? approval.review : "long"))
                : null;
        NotificationCompat.Builder builder = base(approval, locked)
                .setSilent(!alert).setOnlyAlertOnce(true);
        if (locked || !buttons) {
            builder.setContentText(text).setStyle(new NotificationCompat.BigTextStyle().bigText(text));
        } else {
            String whole = (status == null ? "" : status + "\n")
                    + (approval.why.isEmpty() ? "" : context.getString(R.string.approval_why, approval.why) + "\n"
                    + context.getString(R.string.approval_command) + "\n") + approval.body;
            boolean oneLine = status == null && approval.why.isEmpty()
                    && approval.body.length() <= ONE_LINE && approval.body.indexOf('\n') < 0;
            builder.setContentText(oneLine ? approval.body : context.getString(R.string.approval_expand))
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(whole))
                    .addAction(answer(approval, Approval.ONCE, R.string.approval_once))
                    .addAction(answer(approval, Approval.DENY, R.string.approval_deny));
        }
        if (!locked && phase != ApprovalDesk.Phase.SENDING) {
            builder.addAction(new NotificationCompat.Action.Builder(0, context.getString(R.string.approval_review), open(approval)).build());
        }
        // Lets a restarted service go on with it, under the same deadline.
        builder.getExtras().putString(APPROVAL, approval.serialize());
        long left = approval.deadline - SystemClock.elapsedRealtime() + GRACE_MILLIS;
        builder.setTimeoutAfter(phase == ApprovalDesk.Phase.UNCONFIRMED ? DAY_MILLIS
                : phase == ApprovalDesk.Phase.SENDING ? Math.max(left, ApprovalDesk.SENDING_MILLIS + GRACE_MILLIS) : Math.max(1, left));
        post(approval, builder.build());
    }

    @Override public void end(Approval approval, ApprovalDesk.End end, String choice) {
        String text;
        long timeout = DAY_MILLIS;
        switch (end) {
            case ACCEPTED:
                text = context.getString(Approval.ONCE.equals(choice) ? R.string.approval_accepted_once : R.string.approval_accepted_deny);
                timeout = 10_000L;
                break;
            case CLOSED:
                text = context.getString(R.string.approval_closed);
                timeout = 60_000L;
                break;
            case CHANGED: text = context.getString(R.string.approval_changed); break;
            case LATER: text = context.getString(R.string.approval_later); break;
            default: text = context.getString(R.string.approval_expired);
        }
        withdraw(approval.id);
        post(approval, base(approval, locked()).setSilent(true).setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text)).setTimeoutAfter(timeout).build());
    }

    @Override public void dismiss(String id) {
        withdraw(id);
        NotificationManagerCompat.from(context).cancel(Approval.tag(id), ChannelService.ALERT_ID);
    }

    private void post(Approval approval, Notification notification) {
        ChannelState.ifActive(context, approval.bridge, approval.client, () -> {
            try {
                NotificationManagerCompat.from(context).notify(Approval.tag(approval.id), ChannelService.ALERT_ID, notification);
            } catch (SecurityException ignored) {
                // Notifications were turned off; the app still has the request.
            }
        });
    }

    private NotificationCompat.Builder base(Approval approval, boolean locked) {
        Notification hidden = new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle("Hermes")
                .setContentText(context.getString(R.string.approval_locked)).build();
        return new NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(locked ? "Hermes" : context.getString(R.string.approval_title, approval.from))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setPublicVersion(hidden)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setLocalOnly(true) // Not to a watch, which has its own lock.
                .setAllowSystemGeneratedContextualActions(false)
                .setAutoCancel(true)
                .setContentIntent(open(approval));
    }

    private int reason(String review) {
        switch (review) {
            case "long": return R.string.approval_long;
            case "secret": return R.string.approval_secret;
            case "choices": return R.string.approval_choices;
            default: return R.string.approval_hidden;
        }
    }

    private String status(ApprovalDesk.Phase phase, String choice) {
        switch (phase) {
            case SENDING: return context.getString(Approval.ONCE.equals(choice) ? R.string.approval_sending_once : R.string.approval_sending_deny);
            case UNSENT: return context.getString(R.string.approval_unsent);
            case UNCONFIRMED: return context.getString(R.string.approval_unconfirmed);
            default: return null;
        }
    }

    private NotificationCompat.Action answer(Approval approval, String choice, int label) {
        return new NotificationCompat.Action.Builder(0, context.getString(label), answerIntent(approval.id, choice, approval,
                PendingIntent.FLAG_UPDATE_CURRENT))
                .setAllowGeneratedReplies(false).setContextual(false).setShowsUserInterface(false)
                .setAuthenticationRequired(true).build();
    }

    /** The data makes it one intent per request and button; extras would not. */
    private PendingIntent answerIntent(String id, String choice, Approval approval, int flags) {
        Intent intent = new Intent(context, ChannelService.class).setAction(ChannelService.ANSWER)
                .setData(Uri.fromParts("hermex-approval", id, choice));
        if (approval != null) intent.putExtra(ChannelService.APPROVAL, approval.serialize()).putExtra(ChannelService.CHOICE, choice);
        flags |= PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_ONE_SHOT; // Both are part of its identity.
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? PendingIntent.getForegroundService(context, ChannelService.ALERT_ID, intent, flags)
                : PendingIntent.getService(context, ChannelService.ALERT_ID, intent, flags);
    }

    /** Nobody who kept a button can press it later. */
    private void withdraw(String id) {
        for (String choice : new String[] {Approval.ONCE, Approval.DENY}) {
            PendingIntent intent = answerIntent(id, choice, null, PendingIntent.FLAG_NO_CREATE);
            if (intent != null) intent.cancel();
        }
    }

    private PendingIntent open(Approval approval) {
        return ChannelService.openApp(context, approval.channel == null ? null : approval.bridge, approval.client, approval.channel);
    }
}
