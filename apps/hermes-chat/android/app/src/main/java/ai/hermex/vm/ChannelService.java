package ai.hermex.vm;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;

public final class ChannelService extends Service {
    static final String CHECK = "ai.hermex.vm.channel.CHECK";
    static final String OPEN = "ai.hermex.vm.channel.OPEN";
    static final String BRIDGE = "channelBridge";
    static final String CLIENT = "channelClient";
    static final String CHANNEL = "channelId";
    private static final String ONGOING_CHANNEL = "channel-connection";
    private static final String ALERT_CHANNEL = "channel-messages";
    private static final int ONGOING_ID = 0x484301;
    private static final int ALERT_ID = 0x484302;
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

    @Override public void onCreate() {
        super.onCreate();
        executor.setRemoveOnCancelPolicy(true);
        connectivity = getSystemService(ConnectivityManager.class);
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
        executor.execute(() -> activate(configured));
        return START_STICKY;
    }

    private void activate(ChannelState configured) {
        if (configured.sameAs(subscription)) return;
        closeSockets();
        subscription = configured;
        String request = ChannelDoorbell.request(configured.bridge, configured.client);
        for (String relay : configured.relays) {
            ChannelRelay connection = new ChannelRelay(http, relay, request, executor, SystemClock::elapsedRealtime, frame -> {
                ChannelDoorbell bell = ChannelDoorbell.parse(frame, configured.bridge, configured.client, configured.key);
                if (bell != null) ChannelState.received(this, configured, bell, (message, alert) -> post(configured, message, alert));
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
        Notification alert = new NotificationCompat.Builder(this, ALERT_CHANNEL)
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
        Intent intent = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int id = ONGOING_ID;
        if (configured != null) {
            id = ALERT_ID;
            intent.setAction(OPEN).putExtra(BRIDGE, configured.bridge).putExtra(CLIENT, configured.client)
                    .putExtra(CHANNEL, channel)
                    // Extras do not tell pending intents apart, so channels would share the latest one.
                    .setData(Uri.fromParts("hermex-channel", channel, null));
        }
        return PendingIntent.getActivity(this, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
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
