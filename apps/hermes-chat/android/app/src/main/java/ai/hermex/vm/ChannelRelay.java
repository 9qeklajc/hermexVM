package ai.hermex.vm;

import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/** One subscription/socket. Its owner and callbacks run on the same executor. */
final class ChannelRelay {
    interface Clock { long millis(); }
    interface Listener { void onFrame(String frame); }
    // Just under the 15-minute alarm, so an exactly periodic alarm finds a quiet socket stale.
    private static final long HEALTH_MILLIS = 14 * 60_000L;
    private static final long STABLE_MILLIS = 65_000L;
    // Bounds memory, but holds all stored doorbells and their EOSE, which arrive in one burst.
    private static final int MAX_PENDING_FRAMES = 2 * ChannelDoorbell.STORED_DOORBELLS;

    private final OkHttpClient client;
    private final Request request;
    private final String subscription;
    private final ScheduledExecutorService executor;
    private final Clock clock;
    private final Listener listener;
    private final AtomicInteger pendingFrames = new AtomicInteger();

    private WebSocket socket;
    private ScheduledFuture<?> reconnect;
    private int attempts;
    private long opened = -1;
    private long lastActivity;
    private boolean closed;
    private Runnable storedEventsHandled;

    ChannelRelay(OkHttpClient client, String url, String subscription, ScheduledExecutorService executor, Clock clock, Listener listener) {
        this.client = client;
        request = new Request.Builder().url(url).build();
        this.subscription = subscription;
        this.executor = executor;
        this.clock = clock;
        this.listener = listener;
    }

    void networkChanged() {
        attempts = 0;
        replace();
    }

    void check() { check(null); }

    boolean check(Runnable afterStoredEvents) {
        if (closed || (socket != null && clock.millis() - lastActivity < HEALTH_MILLIS)) return false;
        storedEventsHandled = afterStoredEvents;
        replace();
        return true;
    }

    private void replace() {
        cancel();
        if (!closed) connect();
    }

    private void connect() {
        lastActivity = clock.millis();
        opened = -1;
        socket = client.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                dispatch(() -> {
                    if (ws != socket) return;
                    opened = lastActivity = clock.millis();
                    if (!ws.send(subscription)) dropped(ws);
                });
            }

            @Override public void onMessage(WebSocket ws, String text) {
                if (text.length() > ChannelDoorbell.MAX_FRAME_CHARS || pendingFrames.get() >= MAX_PENDING_FRAMES) return;
                pendingFrames.incrementAndGet();
                dispatch(() -> {
                    try {
                        if (ws != socket) return;
                        lastActivity = clock.millis();
                        listener.onFrame(text);
                        if (storedEventsHandled != null && ChannelDoorbell.endOfStoredEvents(text)) finishStoredEvents();
                    } finally {
                        pendingFrames.decrementAndGet();
                    }
                });
            }

            @Override public void onClosing(WebSocket ws, int code, String reason) {
                dispatch(() -> dropped(ws));
            }

            @Override public void onFailure(WebSocket ws, Throwable failure, Response response) {
                dispatch(() -> dropped(ws));
            }
        });
    }

    private void dispatch(Runnable action) {
        try {
            executor.execute(action);
        } catch (java.util.concurrent.RejectedExecutionException ignored) {
            // Socket callback after its service shut down.
        }
    }

    private void dropped(WebSocket ws) {
        if (ws != socket) return;
        cancel();
        if (closed) return;
        if (opened >= 0 && clock.millis() - opened >= STABLE_MILLIS) attempts = 0;
        long delay = backoffMillis(attempts, Math.random());
        attempts = Math.min(20, attempts + 1);
        reconnect = executor.schedule(this::connect, delay, TimeUnit.MILLISECONDS);
    }

    static long backoffMillis(int attempt, double jitter) {
        long ceiling = Math.min(120_000L, 1_000L << Math.min(attempt, 7));
        return ceiling / 2 + (long) (ceiling / 2 * jitter);
    }

    private void cancel() {
        if (reconnect != null) reconnect.cancel(false);
        reconnect = null;
        WebSocket current = socket;
        socket = null;
        if (current != null) current.cancel();
    }

    private void finishStoredEvents() {
        Runnable handled = storedEventsHandled;
        storedEventsHandled = null;
        if (handled != null) handled.run();
    }

    void close() {
        finishStoredEvents();
        closed = true;
        cancel();
    }
}
