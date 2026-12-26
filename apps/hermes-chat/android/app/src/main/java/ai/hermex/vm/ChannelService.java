package ai.hermex.vm;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import org.json.JSONArray;
import org.json.JSONObject;

public final class ChannelService extends Service {
    static final String CHECK = "ai.hermex.vm.channel.CHECK";
    static final String OPEN = "ai.hermex.vm.channel.OPEN";
    static final String BRIDGE = "channelBridge";
    static final String CLIENT = "channelClient";
    static final String CHANNEL = "channelId";
    static final String ANSWER = "ai.hermex.vm.channel.ANSWER";
    static final String APPROVAL = "approval";
    static final String CHOICE = "choice";
    private static final String ONGOING_CHANNEL = "channel-connection";
    private static final String ALERT_CHANNEL = "channel-messages";
    private static final int ONGOING_ID = 0x484301;
    static final int ALERT_ID = 0x484302;
    private static final String REQUEST = "request";
    /** How soon an approval that was answered elsewhere leaves the notifications. */
    private static final long READ_MILLIS = 15_000L;
    private static final int READ_ATTEMPTS = 4;
    private static final long CHECK_MILLIS = 15 * 60_000L;
    private static volatile ChannelService running;

    private final ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1);
    private final OkHttpClient http = new OkHttpClient.Builder().pingInterval(65, TimeUnit.SECONDS).build();
    private final List<ChannelRelay> relays = new ArrayList<>();
    private ChannelState subscription;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;
    private ScheduledFuture<?> networkRecovery;
    private Network activeNetwork;

    // Approvals; on the main thread only.
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable tick = this::tick;
    private final Runnable watchLock = this::watchLock;
    /** Channels whose notification says that Hermes asks, and the first reading that knows of it. */
    private final Map<String, Integer> requestNotices = new HashMap<>();
    private ApprovalNotices notices;
    private ApprovalDesk desk;
    private ApprovalWorker worker;
    private ChannelState account;
    private int token;
    private int attempts;
    private long latestSeq;
    private boolean reading;
    private PowerManager.WakeLock approvalLock;
    private final BroadcastReceiver lockChanges = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { watchLock(); }
    };

    @Override public void onCreate() {
        super.onCreate();
        executor.setRemoveOnCancelPolicy(true);
        connectivity = getSystemService(ConnectivityManager.class);
        notices = new ApprovalNotices(this);
        desk = new ApprovalDesk(ChannelState.claims(this), notices);
        worker = new ApprovalWorker(this, main, new WorkerListener());
        PowerManager power = getSystemService(PowerManager.class);
        if (power != null) {
            approvalLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ai.hermex.vm:approval");
            approvalLock.setReferenceCounted(false);
        }
        IntentFilter changes = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        changes.addAction(Intent.ACTION_SCREEN_ON);
        changes.addAction(Intent.ACTION_USER_PRESENT);
        ContextCompat.registerReceiver(this, lockChanges, changes, ContextCompat.RECEIVER_NOT_EXPORTED);
        activeNetwork = connectivity == null ? null : connectivity.getActiveNetwork();
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { networkChanged(); }
            @Override public void onLost(Network network) { networkChanged(); }
        };
        if (connectivity != null) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    connectivity.registerDefaultNetworkCallback(networkCallback);
                } else {
                    connectivity.registerNetworkCallback(new NetworkRequest.Builder()
                            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), networkCallback);
                }
            } catch (RuntimeException e) {
                networkCallback = null;
            }
        }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        ChannelState configured = ChannelState.load(this);
        try {
            createChannels();
            startForeground(ONGOING_ID, new NotificationCompat.Builder(this, ONGOING_CHANNEL)
                    .setSmallIcon(android.R.drawable.stat_notify_sync_noanim)
                    .setContentTitle("Hermes Channel")
                    .setContentText("Listening for agent messages")
                    .setPriority(NotificationCompat.PRIORITY_LOW)
                    .setOngoing(true)
                    .setOnlyAlertOnce(true)
                    .setContentIntent(openApp(null, null))
                    .build());
        } catch (IllegalStateException | SecurityException e) {
            // Includes ForegroundServiceStartNotAllowedException on Android 12+.
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (configured == null || !canNotify(this)) {
            // A stop can race a pending startForegroundService request.
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        running = this;
        scheduleCheck(this);
        adopt(configured);
        if (intent != null && ANSWER.equals(intent.getAction())) answer(intent);
        executor.execute(() -> activate(configured));
        return START_STICKY;
    }

    /** Approvals of the account in use, and of no other one. */
    private void adopt(ChannelState configured) {
        boolean first = account == null;
        if (!first && !configured.sameAs(account)) {
            desk.interrupted();
            worker.close();
            reading = false;
            requestNotices.clear();
            latestSeq = 0;
        }
        account = configured;
        desk.account(configured.bridge, configured.client);
        if (!first) return;
        long now = SystemClock.elapsedRealtime();
        for (Approval approval : notices.shown()) {
            if (!desk.add(approval, now, false)) notices.dismiss(approval.id);
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            if (shown.getNotification().extras.getBoolean(REQUEST)) requestNotices.put(shown.getTag(), 0);
        }
        attempts = desk.hasChannels() || !requestNotices.isEmpty() ? READ_ATTEMPTS : 0;
        tick();
    }

    private void answer(Intent intent) {
        Approval approval = Approval.restore(intent.getStringExtra(APPROVAL));
        String choice = intent.getStringExtra(CHOICE);
        long now = SystemClock.elapsedRealtime();
        if (approval != null && desk.tap(approval, choice, notices.locked(), now)) {
            awake(ApprovalDesk.SENDING_MILLIS);
            worker.answer(approval, choice, latestSeq, now);
        }
        tick();
    }

    private void requestArrived(ChannelDoorbell bell) {
        latestSeq = Math.max(latestSeq, bell.seq);
        if (bell.isRequest()) requestNotices.put(bell.channel, token + 1);
        else requestNotices.remove(bell.channel);
        if (!bell.isRequest() && !desk.hasChannels()) return;
        // A message after a request usually means that it was answered.
        attempts = READ_ATTEMPTS;
        read();
        tick();
    }

    private void read() {
        if (reading) return;
        reading = true;
        awake(desk.isSending() ? ApprovalDesk.SENDING_MILLIS : 45_000L); // A shorter time would replace it.
        worker.read(++token, latestSeq);
    }

    private void awake(long millis) {
        if (approvalLock != null) approvalLock.acquire(millis);
    }

    private void rest() {
        if (!reading && !desk.isSending() && approvalLock != null && approvalLock.isHeld()) approvalLock.release();
    }

    /** Runs only while something is open. */
    private void tick() {
        main.removeCallbacks(tick);
        long now = SystemClock.elapsedRealtime();
        desk.expire(now);
        // In the app its own connection takes the notifications down.
        boolean inApp = MainActivity.inForeground();
        if (inApp) attempts = 0;
        boolean wanted = !inApp && (desk.hasChannels() || attempts > 0);
        if (wanted) read();
        else if (!desk.isSending()) {
            worker.close();
            reading = false;
            rest();
        }
        if (attempts > 0 || !desk.isEmpty()) tickLater();
    }

    private void tickLater() {
        main.removeCallbacks(tick);
        long next = desk.nextDeadline() - SystemClock.elapsedRealtime();
        main.postDelayed(tick, Math.max(250, Math.min(READ_MILLIS, next)));
        watchLock();
    }

    /** The broadcasts say when to look, but not every way to unlock sends one in time. */
    private void watchLock() {
        main.removeCallbacks(watchLock);
        if (desk.isEmpty()) return;
        if (notices.lockChanged()) desk.redraw();
        PowerManager power = getSystemService(PowerManager.class);
        if (power != null && power.isInteractive()) main.postDelayed(watchLock, 1_000);
    }

    private final class WorkerListener implements ApprovalWorker.Listener {
        @Override public String account() { return ChannelState.account(ChannelService.this); }

        @Override public void saveCursor(String storeId, long seq) { ChannelState.saveCursor(ChannelService.this, account, storeId, seq); }

        @Override public void opened(int read, JSONArray approvals, List<String> asking) {
            reading = false;
            attempts = 0;
            long now = SystemClock.elapsedRealtime();
            List<Approval> open = new ArrayList<>();
            for (int i = 0; i < approvals.length(); i++) {
                JSONObject notice = approvals.optJSONObject(i);
                Approval approval = notice == null ? null : Approval.parse(account.bridge, account.client, notice, now);
                if (approval == null) continue;
                // Then the notice that Hermes asks has to stay.
                if (notices.blocked()) asking.add(approval.channel);
                else open.add(approval);
            }
            desk.channels(open, now);
            for (Map.Entry<String, Integer> entry : new ArrayList<>(requestNotices.entrySet())) {
                if (entry.getValue() > read) {
                    attempts = READ_ATTEMPTS; // It rang while this was being read.
                } else if (!asking.contains(entry.getKey())) {
                    // Its approval has a notification of its own now, or has ended.
                    requestNotices.remove(entry.getKey());
                    NotificationManagerCompat.from(ChannelService.this).cancel(entry.getKey(), ALERT_ID);
                }
            }
            rest();
            if (attempts > 0) read();
            tickLater();
        }

        @Override public void failed(int read) {
            reading = false;
            attempts = Math.max(0, attempts - 1);
            rest();
            tickLater();
        }

        @Override public void answered(String id, String result) {
            desk.result(id, result, SystemClock.elapsedRealtime());
            rest();
            tickLater();
        }

        @Override public void gone() {
            reading = false;
            attempts = Math.max(0, attempts - 1);
            desk.interrupted();
            rest();
            tickLater();
        }
    }

    /** An approval of an agent chat, which only the app hears of. */
    static boolean showApproval(Approval approval) {
        ChannelService service = running;
        if (service == null || MainActivity.inForeground() || !canNotify(service)) return false;
        service.main.post(() -> {
            if (running != service || MainActivity.inForeground()) return;
            service.desk.add(approval, SystemClock.elapsedRealtime(), true);
            service.tick();
        });
        return true;
    }

    static void settleApprovals(Context context, List<String> ids) {
        ChannelService service = running;
        if (service != null) {
            service.main.post(() -> { for (String id : ids) service.desk.settle(id); });
        } else {
            for (String id : ids) NotificationManagerCompat.from(context).cancel(Approval.tag(id), ALERT_ID);
        }
    }

    private void activate(ChannelState configured) {
        if (configured.sameAs(subscription)) return;
        closeSockets();
        subscription = configured;
        String request = ChannelDoorbell.request(configured.bridge, configured.client);
        for (String relay : configured.relays) {
            ChannelRelay connection = new ChannelRelay(http, relay, request, executor, SystemClock::elapsedRealtime, frame -> {
                ChannelDoorbell bell = ChannelDoorbell.parse(frame, configured.bridge, configured.client, configured.key);
                if (bell != null) ChannelState.received(this, configured, bell, (message, alert) -> {
                    if (!post(configured, message, alert)) return false;
                    if (alert == ChannelReplay.Alert.MESSAGE) main.post(() -> { if (running == this && configured.sameAs(account)) requestArrived(message); });
                    return true;
                });
            });
            relays.add(connection);
            connection.check();
        }
    }

    private void networkChanged() {
        try {
            executor.execute(() -> {
                if (networkRecovery != null) networkRecovery.cancel(false);
                networkRecovery = executor.schedule(() -> {
                    Network network = connectivity.getActiveNetwork();
                    if (Objects.equals(network, activeNetwork)) return;
                    activeNetwork = network;
                    for (ChannelRelay relay : relays) relay.networkChanged();
                }, 750, TimeUnit.MILLISECONDS);
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            // The service was stopped after delivery of the callback.
        }
    }

    private void verifySockets() {
        PowerManager power = getSystemService(PowerManager.class);
        PowerManager.WakeLock lock = power == null ? null : power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ai.hermex.vm:channel-check");
        if (lock != null) {
            lock.setReferenceCounted(false);
            lock.acquire(15_000L);
        }
        try {
            executor.execute(() -> {
                // Each reopened subscription releases its share after handling stored events (EOSE).
                int[] remaining = {1};
                Runnable completed = () -> {
                    if (--remaining[0] == 0 && lock != null && lock.isHeld()) lock.release();
                };
                for (ChannelRelay relay : relays) {
                    remaining[0]++;
                    if (!relay.check(completed)) completed.run();
                }
                completed.run();
            });
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            if (lock != null && lock.isHeld()) lock.release();
        }
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        if (ChannelState.load(this) != null) scheduleCheck(this);
    }

    @Override public void onDestroy() {
        if (running == this) running = null;
        main.removeCallbacksAndMessages(null);
        desk.interrupted();
        worker.close();
        unregisterReceiver(lockChanges);
        if (approvalLock != null && approvalLock.isHeld()) approvalLock.release();
        if (connectivity != null && networkCallback != null) {
            try {
                connectivity.unregisterNetworkCallback(networkCallback);
            } catch (IllegalArgumentException ignored) {}
        }
        executor.execute(() -> {
            if (networkRecovery != null) networkRecovery.cancel(false);
            closeSockets();
            http.dispatcher().executorService().shutdown();
            http.connectionPool().evictAll();
        });
        executor.shutdown();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    private void closeSockets() {
        for (ChannelRelay relay : relays) relay.close();
        relays.clear();
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(ONGOING_CHANNEL, "Channel connection", NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(ALERT_CHANNEL, "Channel messages", NotificationManager.IMPORTANCE_HIGH));
    }

    static boolean canNotify(Context context) {
        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            NotificationChannel channel = manager == null ? null : manager.getNotificationChannel(ALERT_CHANNEL);
            return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        }
        return true;
    }

    private boolean post(ChannelState configured, ChannelDoorbell message, ChannelReplay.Alert decision) {
        if (MainActivity.inForeground() || !canNotify(this)) return false;
        boolean hint = decision == ChannelReplay.Alert.SYNC_HINT;
        String title = hint ? "New channel activity" : message.title;
        String body = hint ? "Open to sync." : message.body;
        Bundle extras = new Bundle();
        extras.putBoolean(REQUEST, !hint && message.isRequest());
        Notification alert = new NotificationCompat.Builder(this, ALERT_CHANNEL)
                .addExtras(extras)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setContentIntent(openApp(configured, message.channel))
                .build();
        try {
            NotificationManagerCompat.from(this).notify(message.channel, ALERT_ID, alert); // One per channel.
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }

    private PendingIntent openApp(ChannelState configured, String channel) {
        return openApp(this, configured == null ? null : configured.bridge, configured == null ? null : configured.client, channel);
    }

    /** The app as it is, or one channel if a bridge is given. */
    static PendingIntent openApp(Context context, String bridge, String client, String channel) {
        Intent intent = new Intent(context, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int id = ONGOING_ID;
        if (bridge != null) {
            id = ALERT_ID;
            intent.setAction(OPEN).putExtra(BRIDGE, bridge).putExtra(CLIENT, client)
                    .putExtra(CHANNEL, channel)
                    // Extras do not tell pending intents apart, so channels would share the latest one.
                    .setData(Uri.fromParts("hermex-channel", channel, null));
        }
        return PendingIntent.getActivity(context, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private static PendingIntent checkIntent(Context context) {
        Intent intent = new Intent(context, ChannelReceiver.class).setAction(CHECK);
        return PendingIntent.getBroadcast(context, ONGOING_ID, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void scheduleCheck(Context context) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + CHECK_MILLIS, checkIntent(context));
    }

    static void alarm(Context context) {
        if (ChannelState.load(context) == null) return;
        if (!canNotify(context)) {
            stop(context);
            return;
        }
        scheduleCheck(context);
        ChannelService service = running;
        if (service != null) service.verifySockets();
        else requestStart(context);
    }

    static boolean requestStart(Context context) {
        if (!canNotify(context)) return false;
        try {
            ContextCompat.startForegroundService(context, new Intent(context, ChannelService.class));
            return true;
        } catch (IllegalStateException | SecurityException e) {
            // Android may disallow a background FGS start. The next permitted start can recover.
            return false;
        }
    }

    static void stop(Context context) {
        context.stopService(new Intent(context, ChannelService.class));
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) alarms.cancel(checkIntent(context));
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            if (shown.getId() == ALERT_ID) manager.cancel(shown.getTag(), ALERT_ID);
        }
    }

    static void cancelAlerts(Context context, List<String> channels) {
        for (String channel : channels) NotificationManagerCompat.from(context).cancel(channel, ALERT_ID);
    }
}
