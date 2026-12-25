package ai.hermex.vm;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.net.InetAddress;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.Dispatcher;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.SocketPolicy;
import okio.Buffer;
import okio.ByteString;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class DirectHttpTest {
    private static final String TICKET = "0123456789abcdef0123456789abcdef";
    private static final String SECRET = TICKET + TICKET;
    private final MockWebServer bridge = new MockWebServer();
    private final OkHttpClient client = new OkHttpClient();
    private File part;

    @Before public void start() throws IOException {
        bridge.start(InetAddress.getByName("127.0.0.1"), 0);
        part = File.createTempFile("direct", ".part");
    }

    @After public void stop() throws IOException {
        bridge.shutdown();
        client.dispatcher().executorService().shutdownNow();
        client.connectionPool().evictAll();
        part.delete();
    }

    private DirectHttp http() {
        // One address, as with a mesh literal; "localhost" can have two.
        return new DirectHttp(client, bridge.url("/").newBuilder().host("127.0.0.1").build(), TICKET, SECRET);
    }

    private static String hmac(String text) { return ByteString.encodeUtf8(text).hmacSha256(ByteString.decodeHex(SECRET)).hex(); }

    private static String nonce(RecordedRequest request) { return request.getHeader("Authorization").split(":")[1]; }

    private void answer(Supplier<MockResponse> response) {
        bridge.setDispatcher(new Dispatcher() {
            @Override public MockResponse dispatch(RecordedRequest request) {
                return response.get().setHeader("X-Hermex-Proof", hmac("answer\n" + nonce(request)));
            }
        });
    }

    private static byte[] bytes(int count) {
        byte[] data = new byte[count];
        for (int i = 0; i < count; i++) data[i] = (byte) (i * 31);
        return data;
    }

    @Test public void acceptsOnlyLiteralMeshAddresses() {
        assertEquals("http://[fd12::3]:9000/", DirectHttp.meshUrl("fd12::3", 9000).toString());
        assertEquals("http://[fdff::1]:9000/", DirectHttp.meshUrl("FDFF:0:0::1", 9000).toString());
        for (String host : new String[] { null, "", "192.168.1.2", "127.0.0.1", "::1", "fc00::1", "fe80::1", "2001:db8::fd00",
                "::ffff:10.0.0.1", "bridge.example", "fd00.example", "fd00::1%wlan0", "[fd00::1]", "fd00::1@evil", "fd00" })
            assertThrows(host, IllegalArgumentException.class, () -> DirectHttp.meshUrl(host, 9000));
    }

    @Test public void signsRequestsAndNeverSendsTheSecret() throws Exception {
        answer(() -> new MockResponse().setResponseCode(204));
        http().upload(46, bytes(100));
        RecordedRequest request = bridge.takeRequest(5, TimeUnit.SECONDS);
        assertEquals("PUT", request.getMethod());
        assertEquals("/v1/chunks?from=46", request.getPath());
        assertEquals("Hermex " + TICKET + ":" + nonce(request) + ":" + hmac("PUT\n/v1/chunks?from=46\n" + nonce(request)),
                request.getHeader("Authorization"));
        assertArrayEquals(bytes(100), request.getBody().readByteArray());
        assertFalse(request.getHeaders().toString().contains(SECRET));
        http().probe();
        assertNotEquals(nonce(request), nonce(bridge.takeRequest(5, TimeUnit.SECONDS)));
    }

    @Test public void refusesAHostThatDoesNotKnowTheSecret() throws Exception {
        for (String proof : new String[] { "", hmac("answer\nother") }) {
            bridge.setDispatcher(new Dispatcher() {
                @Override public MockResponse dispatch(RecordedRequest request) {
                    return new MockResponse().setHeader("X-Hermex-Proof", proof).setBody(new Buffer().write(bytes(10)));
                }
            });
            assertThrows(IOException.class, () -> http().probe());
            assertThrows(IOException.class, () -> http().download(part, 0, 10, bytes -> {}));
            assertEquals(0, part.length());
        }
    }

    @Test public void appendsToWhatIsOnDiskAndKeepsItWhenTheConnectionBreaks() throws Exception {
        byte[] file = bytes(500_000);
        Files.write(part.toPath(), Arrays.copyOf(file, 1000));
        answer(() -> new MockResponse().setBody(new Buffer().write(file, 1000, 499_000)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY));
        assertThrows(IOException.class, () -> http().download(part, 1000, file.length, bytes -> {}));
        int kept = (int) part.length();
        assertTrue(kept >= 1000 && kept < file.length);
        assertArrayEquals(Arrays.copyOf(file, kept), Files.readAllBytes(part.toPath()));
        answer(() -> new MockResponse().setBody(new Buffer().write(file, kept, file.length - kept)));
        http().download(part, kept, file.length, bytes -> {});
        assertArrayEquals(file, Files.readAllBytes(part.toPath()));
    }

    @Test public void refusesWrongLengthsOffsetsAndRedirects() {
        answer(() -> new MockResponse().setBody("too long"));
        assertThrows(IOException.class, () -> http().download(part, 0, 5, bytes -> {}));
        assertThrows(IOException.class, () -> http().download(part, 1, 9, bytes -> {}));
        answer(() -> new MockResponse().setResponseCode(302).setHeader("Location", bridge.url("/else")));
        assertThrows(IOException.class, () -> http().probe());
        assertEquals(0, part.length());
    }

    @Test public void probesBrieflyAndCanBeCancelled() throws Exception {
        answer(() -> new MockResponse().setResponseCode(204).setHeadersDelay(4, TimeUnit.SECONDS));
        long started = System.nanoTime();
        assertThrows(IOException.class, () -> http().probe());
        assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 3_500);
        answer(() -> new MockResponse().setBody(new Buffer().write(bytes(100_000))).throttleBody(1_000, 1, TimeUnit.SECONDS));
        DirectHttp slow = http();
        Thread stop = new Thread(() -> {
            try { Thread.sleep(500); } catch (InterruptedException e) { return; }
            slow.cancel();
        });
        stop.start();
        started = System.nanoTime();
        assertThrows(IOException.class, () -> slow.download(part, 0, 100_000, bytes -> {}));
        assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started) < 4_000);
        assertThrows(IOException.class, slow::probe);
    }
}
