package ai.hermex.vm;

import static org.junit.Assert.*;

import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import okhttp3.OkHttpClient;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class ChannelRelayTest {
    @Test public void reconnectsAndCatchesLatestMissedDoorbellAfterSocketDrop() throws Exception {
        JSONObject frames = Nip44Test.fixture("channel-doorbells.json");
        String bridge = frames.getString("bridgePubkey");
        String client = frames.getString("clientPubkey");
        byte[] key = Nip44Test.hex(frames.getString("key"));
        BlockingQueue<String> requests = new LinkedBlockingQueue<>();
        BlockingQueue<ChannelDoorbell> bells = new LinkedBlockingQueue<>();
        ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1);
        OkHttpClient http = new OkHttpClient.Builder().pingInterval(65, TimeUnit.SECONDS).build();
        try (MockWebServer relay = new MockWebServer()) {
            relay.enqueue(reply(requests, frames.getJSONArray("first"), true));
            relay.enqueue(reply(requests, frames.getJSONArray("missed"), false));
            relay.start();
            ChannelRelay connection = new ChannelRelay(http, relay.url("/").toString(), ChannelDoorbell.request(bridge, client),
                    executor, () -> TimeUnit.NANOSECONDS.toMillis(System.nanoTime()), text -> {
                        ChannelDoorbell bell = ChannelDoorbell.parse(text, bridge, client, key);
                        if (bell != null) bells.add(bell);
                    });
            try {
                executor.execute(connection::check);
                assertSubscription(requests.poll(5, TimeUnit.SECONDS), bridge, client);
                ChannelDoorbell first = bells.poll(5, TimeUnit.SECONDS);
                assertNotNull(first);
                assertEquals(7, first.seq);
                assertSubscription(requests.poll(5, TimeUnit.SECONDS), bridge, client);
                ChannelDoorbell missed = bells.poll(5, TimeUnit.SECONDS);
                assertNotNull(missed);
                assertEquals(8, missed.seq);
                assertEquals(2, relay.getRequestCount());
            } finally {
                executor.submit(connection::close).get(5, TimeUnit.SECONDS);
            }
        } finally {
            executor.shutdownNow();
            http.dispatcher().executorService().shutdownNow();
            http.connectionPool().evictAll();
        }
    }

    @Test public void reopensQuietSocketAndCompletesOnlyAfterStoredEventIsHandled() throws Exception {
        BlockingQueue<WebSocket> sockets = new LinkedBlockingQueue<>();
        BlockingQueue<String> handled = new LinkedBlockingQueue<>();
        AtomicLong now = new AtomicLong();
        ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1);
        OkHttpClient http = new OkHttpClient();
        try (MockWebServer relay = new MockWebServer()) {
            WebSocketListener subscribed = new WebSocketListener() {
                @Override public void onMessage(WebSocket socket, String text) { sockets.add(socket); }
            };
            relay.enqueue(new MockResponse().withWebSocketUpgrade(subscribed));
            relay.enqueue(new MockResponse().withWebSocketUpgrade(subscribed));
            relay.start();
            ChannelRelay connection = new ChannelRelay(http, relay.url("/").toString(), "REQ", executor, now::get, handled::add);
            Runnable completed = () -> handled.add("completed");
            try {
                executor.execute(connection::check);
                assertNotNull(sockets.poll(5, TimeUnit.SECONDS));
                now.set(60_000);
                assertFalse(executor.submit(() -> connection.check(completed)).get(5, TimeUnit.SECONDS));
                now.set(15 * 60_000);
                assertTrue(executor.submit(() -> connection.check(completed)).get(5, TimeUnit.SECONDS));
                WebSocket reopened = sockets.poll(5, TimeUnit.SECONDS);
                assertNotNull(reopened);
                assertNull(handled.poll(200, TimeUnit.MILLISECONDS));
                reopened.send("[\"EVENT\"]");
                reopened.send("[\"EOSE\",\"hermex-channel\"]");
                assertEquals("[\"EVENT\"]", handled.poll(5, TimeUnit.SECONDS));
                assertEquals("[\"EOSE\",\"hermex-channel\"]", handled.poll(5, TimeUnit.SECONDS));
                assertEquals("completed", handled.poll(5, TimeUnit.SECONDS));
            } finally {
                executor.submit(connection::close).get(5, TimeUnit.SECONDS);
            }
        } finally {
            executor.shutdownNow();
            http.dispatcher().executorService().shutdownNow();
            http.connectionPool().evictAll();
        }
    }

    @Test public void handlesEveryStoredDoorbellOfABurst() throws Exception {
        BlockingQueue<String> handled = new LinkedBlockingQueue<>();
        CountDownLatch slow = new CountDownLatch(1);
        ScheduledThreadPoolExecutor executor = new ScheduledThreadPoolExecutor(1);
        OkHttpClient http = new OkHttpClient();
        try (MockWebServer relay = new MockWebServer()) {
            relay.enqueue(new MockResponse().withWebSocketUpgrade(new WebSocketListener() {
                @Override public void onMessage(WebSocket socket, String text) {
                    for (int i = 0; i < ChannelDoorbell.STORED_DOORBELLS; i++) socket.send("[" + i + "]");
                    socket.send("[\"EOSE\",\"hermex-channel\"]");
                }
            }));
            relay.start();
            ChannelRelay connection = new ChannelRelay(http, relay.url("/").toString(), "REQ", executor, () -> 0, frame -> {
                // Posting the first notification takes longer than receiving the rest.
                try { slow.await(5, TimeUnit.SECONDS); } catch (InterruptedException e) { throw new IllegalStateException(e); }
                handled.add(frame);
            });
            try {
                executor.execute(connection::check);
                Thread.sleep(500);
                slow.countDown();
                for (int i = 0; i < ChannelDoorbell.STORED_DOORBELLS; i++) {
                    assertEquals("[" + i + "]", handled.poll(5, TimeUnit.SECONDS));
                }
                assertEquals("[\"EOSE\",\"hermex-channel\"]", handled.poll(5, TimeUnit.SECONDS));
            } finally {
                executor.submit(connection::close).get(5, TimeUnit.SECONDS);
            }
        } finally {
            executor.shutdownNow();
            http.dispatcher().executorService().shutdownNow();
            http.connectionPool().evictAll();
        }
    }

    @Test public void exponentialBackoffIsJitteredAndCapped() {
        assertEquals(500, ChannelRelay.backoffMillis(0, 0));
        assertEquals(750, ChannelRelay.backoffMillis(0, 0.5));
        assertEquals(1500, ChannelRelay.backoffMillis(1, 0.5));
        assertEquals(120_000, ChannelRelay.backoffMillis(20, 1));
    }

    private static MockResponse reply(BlockingQueue<String> requests, JSONArray frame, boolean close) {
        return new MockResponse().withWebSocketUpgrade(new WebSocketListener() {
            @Override public void onMessage(WebSocket socket, String text) {
                requests.add(text);
                socket.send(frame.toString());
                if (close) socket.close(1011, "relay restarted");
            }
        });
    }

    private static void assertSubscription(String request, String bridge, String client) throws Exception {
        assertNotNull(request);
        JSONArray message = new JSONArray(request);
        assertEquals("REQ", message.getString(0));
        JSONObject filter = message.getJSONObject(2);
        assertEquals(1059, filter.getJSONArray("kinds").getInt(0));
        assertEquals(bridge, filter.getJSONArray("authors").getString(0));
        assertEquals(client, filter.getJSONArray("#p").getString(0));
        assertEquals(20, filter.getInt("limit"));
    }
}
