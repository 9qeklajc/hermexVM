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
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;

public final class ChannelService extends Service {
    static final String CHECK = "ai.hermex.vm.channel.CHECK";
    static final String OPEN = "ai.hermex.vm.channel.OPEN";
    static final String BRIDGE = "channelBridge";
    static final String CLIENT = "channelClient";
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

    @Override public void onCreate() {
        super.onCreate();
        executor.setRemoveOnCancelPolicy(true);
        connectivity = getSystemService(ConnectivityManager.class);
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
                    .setContentIntent(openApp(null))
                    .build());
        } catch (IllegalStateException | SecurityException e) {
            // Includes ForegroundServiceStartNotAllowedException on Android 12+.
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        if (configured == null) {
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
                ChannelDoorbell bell = ChannelDoorbell.parse(frame, configured.bridge, configured.client, configured.key,
                        System.currentTimeMillis() / 1000);
                if (bell != null) ChannelState.received(this, configured, bell, message -> post(configured, message));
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
        if (lock != null) lock.acquire(5_000L);
        try {
            executor.execute(() -> {
                try {
                    for (ChannelRelay relay : relays) relay.check();
                } finally {
                    if (lock != null && lock.isHeld()) lock.release();
                }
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

    private boolean post(ChannelState configured, ChannelDoorbell message) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (MainActivity.inForeground() || manager == null || !manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = manager.getNotificationChannel(ALERT_CHANNEL);
            if (channel == null || channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        Notification alert = new NotificationCompat.Builder(this, ALERT_CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(message.title)
                .setContentText(message.body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(message.body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setAutoCancel(true)
                .setContentIntent(openApp(configured))
                .build();
        try {
            manager.notify(ALERT_ID, alert);
            return true;
        } catch (SecurityException e) {
            return false;
        }
    }

    private PendingIntent openApp(ChannelState configured) {
        Intent intent = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int id = ONGOING_ID;
        if (configured != null) {
            id = ALERT_ID;
            intent.setAction(OPEN).putExtra(BRIDGE, configured.bridge).putExtra(CLIENT, configured.client);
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
        scheduleCheck(context);
        ChannelService service = running;
        if (service != null) service.verifySockets();
        else requestStart(context);
    }

    static boolean requestStart(Context context) {
        try {
            ContextCompat.startForegroundService(context, new Intent(context, ChannelService.class));
            return true;
        } catch (IllegalStateException | SecurityException e) {
            // Android may disallow a background FGS start. The next permitted start can recover.
            return false;
        }
    }

    static boolean isRunning() { return running != null; }

    static void stop(Context context) {
        context.stopService(new Intent(context, ChannelService.class));
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        if (alarms != null) alarms.cancel(checkIntent(context));
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager != null) manager.cancel(ALERT_ID);
    }
}
