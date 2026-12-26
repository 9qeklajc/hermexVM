package ai.hermex.vm;

import static org.junit.Assert.*;

import java.io.File;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.UnknownHostException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import javax.net.SocketFactory;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.Dispatcher;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import okio.ByteString;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.function.ThrowingRunnable;

public class MeshNamesTest {
    private static final String TICKET = "0123456789abcdef0123456789abcdef";
    private static final String SECRET = TICKET + TICKET;
    private static final String NAME = "my-server.fips";

    /** A VPN with a route to fd00::/16 only, whose lookups give fixed answers. */
    private static class FakeVpn implements MeshNames.Vpn {
        final List<String> asked = Collections.synchronizedList(new ArrayList<>());
        List<InetAddress> dns = List.of(ip("fd00::53"));
        InetAddress[] answers;

        FakeVpn(String... answers) { this.answers = ips(answers); }
        @Override public Collection<InetAddress> dnsServers() { return dns; }
        @Override public boolean leadsTo(InetAddress address) {
            byte[] bytes = address.getAddress();
            return bytes.length == 16 && (bytes[0] & 0xff) == 0xfd && bytes[1] == 0;
        }
        @Override public InetAddress[] lookup(String name) throws IOException {
            asked.add(name);
            return answers;
        }
    }

    /** A lookup that ignores interruption, like the system's, until it is released. */
    private static final class StuckVpn extends FakeVpn {
        final CountDownLatch release = new CountDownLatch(1);
        final CountDownLatch entered = new CountDownLatch(1);
        StuckVpn() { super("fd00::1"); }
        @Override public InetAddress[] lookup(String name) throws IOException {
            entered.countDown();
            while (true) try { release.await(); return super.lookup(name); } catch (InterruptedException e) { /* Goes on. */ }
        }
    }

    private static InetAddress ip(String literal) {
        try { return InetAddress.getByName(literal); } catch (UnknownHostException e) { throw new AssertionError(e); }
    }

    private static InetAddress[] ips(String... literals) {
        InetAddress[] all = new InetAddress[literals.length];
        for (int i = 0; i < all.length; i++) all[i] = ip(literals[i]);
        return all;
    }

    private final MockWebServer bridge = new MockWebServer();
    private final List<String> connected = Collections.synchronizedList(new ArrayList<>());
    /** Notes where the app connects, and leads all of it to the test's server. */
    private final OkHttpClient client = new OkHttpClient.Builder().socketFactory(new SocketFactory() {
        @Override public Socket createSocket() {
            return new Socket() {
                @Override public void connect(SocketAddress to, int timeout) throws IOException {
                    InetSocketAddress address = (InetSocketAddress) to;
                    connected.add(address.getAddress().getHostAddress());
                    super.connect(new InetSocketAddress("127.0.0.1", address.getPort()), timeout);
                }
            };
        }
        @Override public Socket createSocket(String host, int port) { throw new AssertionError(); }
        @Override public Socket createSocket(String host, int port, InetAddress own, int ownPort) { throw new AssertionError(); }
        @Override public Socket createSocket(InetAddress host, int port) { throw new AssertionError(); }
        @Override public Socket createSocket(InetAddress host, int port, InetAddress own, int ownPort) { throw new AssertionError(); }
    }).build();
    private File part;

    @Before public void start() throws IOException {
        bridge.start(InetAddress.getByName("127.0.0.1"), 0);
        part = File.createTempFile("names", ".part");
        bridge.setDispatcher(new Dispatcher() {
            @Override public MockResponse dispatch(RecordedRequest request) {
                String nonce = request.getHeader("Authorization").split(":")[1];
                MockResponse response = new MockResponse().setHeader("X-Hermex-Proof",
                        ByteString.encodeUtf8("answer\n" + nonce).hmacSha256(ByteString.decodeHex(SECRET)).hex());
                return request.getPath().startsWith("/v1/file") ? response.setBody("hello") : response.setResponseCode(204);
            }
        });
    }

    @After public void stop() throws IOException {
        bridge.shutdown();
        client.connectionPool().evictAll();
        part.delete();
    }

    private DirectHttp http(MeshNames.Vpn vpn) {
        HttpUrl base = new HttpUrl.Builder().scheme("http").host(NAME).port(bridge.getPort()).build();
        return new DirectHttp(client, base, vpn, TICKET, SECRET);
    }

    private static String failure(ThrowingRunnable run) { return DirectHttp.code(assertThrows(IOException.class, run)); }

    private static long millisSince(long started) { return TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started); }

    @Test public void knowsNamesFromAddresses() {
        for (String name : new String[] { NAME, "a.fips", "files.my-server.fips", "npub1" + "q".repeat(58) + ".fips" })
            assertTrue(name, MeshNames.isName(name));
        for (String other : new String[] { null, "", "fips", ".fips", "a.fips.", "A.fips", "-a.fips", "a_b.fips", "a.fips:1",
                "a.fips.example.com", "a.example", "fd00::1", "a@b.fips", "a/b.fips", "a".repeat(64) + ".fips" })
            assertFalse(String.valueOf(other), MeshNames.isName(other));
    }

    @Test public void probesUploadsAndDownloadsAtTheAddressOfTheName() throws Exception {
        FakeVpn vpn = new FakeVpn("fd00::1");
        http(vpn).probe();
        http(vpn).upload(0, new byte[10]);
        http(vpn).download(part, 0, 5, bytes -> {});
        assertEquals("hello", new String(Files.readAllBytes(part.toPath())));
        assertEquals(List.of(NAME, NAME, NAME), vpn.asked);
        // One connection for all three: the pool knows the address, not the name.
        assertEquals(List.of("fd00:0:0:0:0:0:0:1"), connected);
        // The next request sees a new answer; nothing is remembered here.
        vpn.answers = ips("fd00::2");
        http(vpn).probe();
        assertEquals("fd00:0:0:0:0:0:0:2", connected.get(1));
    }

    @Test public void takesOnlyMeshAddressesWithARoute() throws Exception {
        http(new FakeVpn("192.0.2.1", "2001:db8::1", "fe80::1", "fc00::1", "fd99::1", "fd00::7")).probe();
        assertEquals(List.of("fd00:0:0:0:0:0:0:7"), connected);
        for (String[] answers : new String[][] { {}, { "192.0.2.1" }, { "127.0.0.1", "::1" }, { "2001:db8::1" }, { "fc00::1" }, { "fd99::1" } })
            assertEquals("name-not-found", failure(() -> http(new FakeVpn(answers)).probe()));
        assertEquals(1, connected.size());
    }

    @Test public void asksNobodyWhenTheVpnHasNoDnsServerOfItsOwn() {
        for (List<InetAddress> dns : List.of(List.<InetAddress>of(), List.of(ip("192.0.2.53")), List.of(ip("fd00::53"), ip("192.0.2.53")))) {
            FakeVpn vpn = new FakeVpn("fd00::1");
            vpn.dns = dns;
            assertEquals("name-not-found", failure(() -> http(vpn).probe()));
            assertEquals(List.of(), vpn.asked);
        }
    }

    @Test public void saysWhenTheLookupFails() {
        for (Exception error : new Exception[] { new UnknownHostException(NAME), new SecurityException("EPERM") }) {
            FakeVpn vpn = new FakeVpn() {
                @Override public InetAddress[] lookup(String name) throws IOException {
                    if (error instanceof IOException) throw (IOException) error;
                    throw (RuntimeException) error;
                }
            };
            assertEquals("name-not-found", failure(() -> http(vpn).probe()));
            assertEquals("name-not-found", failure(() -> http(vpn).upload(0, new byte[1])));
            assertEquals("name-not-found", failure(() -> http(vpn).download(part, 0, 5, bytes -> {})));
        }
        assertEquals(0, part.length());
        assertEquals(List.of(), connected);
    }

    @Test public void doesNotWaitForAStuckLookupAndKeepsFewThreads() throws Exception {
        StuckVpn vpn = new StuckVpn();
        try {
            long started = System.nanoTime();
            assertEquals("name-not-found", failure(() -> http(vpn).probe()));
            assertTrue(millisSince(started) < 2_500);
            Thread[] callers = new Thread[12];
            for (int i = 0; i < callers.length; i++) {
                callers[i] = new Thread(() -> failure(() -> http(vpn).probe()));
                callers[i].start();
            }
            for (Thread caller : callers) caller.join(5_000);
            assertTrue(millisSince(started) < 6_000);
            long threads = Thread.getAllStackTraces().keySet().stream().filter(t -> t.getName().equals("mesh-names")).count();
            assertTrue("" + threads, threads > 0 && threads <= MeshNames.MAX_THREADS);
        } finally {
            vpn.release.countDown();
        }
        // The threads are free again, and lookups given up while they waited never ran.
        http(new FakeVpn("fd00::1")).probe();
        assertTrue("" + vpn.asked, vpn.asked.size() <= MeshNames.MAX_THREADS);
    }

    @Test public void canBeCancelledDuringTheLookup() throws Exception {
        StuckVpn vpn = new StuckVpn();
        DirectHttp http = http(vpn);
        try {
            new Thread(() -> {
                try { vpn.entered.await(); } catch (InterruptedException e) { return; }
                http.cancel();
            }).start();
            long started = System.nanoTime();
            assertEquals("failed", failure(() -> http.download(part, 0, 5, bytes -> {})));
            assertTrue(millisSince(started) < 1_000);
        } finally {
            vpn.release.countDown();
        }
        assertEquals("failed", failure(http::probe));
        assertEquals(List.of(), connected);
    }

    /** The port of a web server or another service instead of the bridge's. */
    @Test public void recognisesAnotherServiceAtThePort() {
        for (MockResponse other : new MockResponse[] { new MockResponse().setBody("<html>"), new MockResponse().setResponseCode(404),
                new MockResponse().setResponseCode(302).setHeader("Location", "/login"), new MockResponse().setResponseCode(401),
                new MockResponse().setResponseCode(426), new MockResponse().setResponseCode(503),
                new MockResponse().setStatus("SSH-2.0-OpenSSH_9.9") }) {
            bridge.setDispatcher(new Dispatcher() {
                @Override public MockResponse dispatch(RecordedRequest request) { return other; }
            });
            assertEquals(other.getStatus(), "wrong-host", failure(() -> http(new FakeVpn("fd00::1")).probe()));
        }
    }
}
