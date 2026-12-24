package ai.hermex.vm;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Lets a reply be read to its end while the screen is off or another app is
 * open. The notification never says what is read: it shows on the lock screen.
 */
public final class ReadingService extends Service {
    static final String PAUSE = "ai.hermex.vm.reading.PAUSE";
    static final String RESUME = "ai.hermex.vm.reading.RESUME";
    static final String STOP = "ai.hermex.vm.reading.STOP";
    private static final String CHANNEL = "reading";
    private static final int ID = 0x484303;
    /** Longer than the time between two calls of awake(). */
    private static final long AWAKE_MS = 60_000;

    private static ReadingService running;
    private static boolean wanted, paused;
    private MediaSession session;
    private PowerManager.WakeLock lock;

    /** Only while the app is on the screen; false if Android does not allow it. */
    static boolean start(Context context) {
        wanted = true;
        paused = false;
        try {
            // Not startForegroundService: that one must not be stopped before it has started.
            context.startService(new Intent(context, ReadingService.class));
            return true;
        } catch (IllegalStateException | SecurityException refused) {
            wanted = false;
            return false;
        }
    }

    static void show(boolean isPaused) {
        paused = isPaused;
        if (running == null) return;
        if (isPaused) running.rest();
        running.update();
    }

    static void stop(Context context) {
        wanted = false;
        if (running != null) running.rest();
        context.stopService(new Intent(context, ReadingService.class));
    }

    /** Keeps the processor awake for a moment; called again and again while reading. */
    static void awake() { if (running != null && !paused) running.lock.acquire(AWAKE_MS); }

    private void rest() { if (lock.isHeld()) lock.release(); }

    @Override public void onCreate() {
        super.onCreate();
        lock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ai.hermex.vm:reading");
        lock.setReferenceCounted(false);
        session = new MediaSession(this, "reading");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { SpeechPlugin.command(RESUME); }
            @Override public void onPause() { SpeechPlugin.command(PAUSE); }
            @Override public void onStop() { SpeechPlugin.command(STOP); }
        });
        session.setMetadata(new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, getString(R.string.reading_title)).build());
        session.setActive(true);
        running = this;
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && intent.getAction() != null) SpeechPlugin.command(intent.getAction());
        if (!wanted) { stopSelf(); return START_NOT_STICKY; }
        update();
        awake();
        return START_NOT_STICKY;
    }

    private void update() {
        session.setPlaybackState(new PlaybackState.Builder()
            .setActions(PlaybackState.ACTION_STOP | PlaybackState.ACTION_PLAY_PAUSE
                | (paused ? PlaybackState.ACTION_PLAY : PlaybackState.ACTION_PAUSE))
            .setState(paused ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_PLAYING,
                PlaybackState.PLAYBACK_POSITION_UNKNOWN, paused ? 0 : 1)
            .build());
        try {
            if (Build.VERSION.SDK_INT >= 29)
                startForeground(ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(ID, notification());
        } catch (IllegalStateException | SecurityException refused) {
            // Then it is as before: reading ends with the screen, and its place is kept.
            SpeechPlugin.foregroundOnly();
        }
    }

    private Notification notification() {
        if (Build.VERSION.SDK_INT >= 26)
            getSystemService(NotificationManager.class).createNotificationChannel(
                new NotificationChannel(CHANNEL, getString(R.string.reading_channel), NotificationManager.IMPORTANCE_LOW));
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        Intent open = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return builder
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setContentTitle(getString(R.string.reading_title))
            .setContentText(getString(paused ? R.string.reading_paused : R.string.reading_running))
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(true)
            .setContentIntent(PendingIntent.getActivity(this, ID, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .addAction(paused
                ? action(RESUME, android.R.drawable.ic_media_play, R.string.reading_resume)
                : action(PAUSE, android.R.drawable.ic_media_pause, R.string.reading_pause))
            .addAction(action(STOP, android.R.drawable.ic_menu_close_clear_cancel, R.string.reading_stop))
            .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken())
                .setShowActionsInCompactView(0, 1))
            .build();
    }

    private Notification.Action action(String name, int icon, int label) {
        PendingIntent intent = PendingIntent.getService(this, ID,
            new Intent(this, ReadingService.class).setAction(name),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(Icon.createWithResource(this, icon), getString(label), intent).build();
    }

    /** The app was swiped away; its place in the reply is saved. */
    @Override public void onTaskRemoved(Intent rootIntent) { SpeechPlugin.command(STOP); }

    @Override public void onDestroy() {
        if (running == this) running = null;
        rest();
        session.release();
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
