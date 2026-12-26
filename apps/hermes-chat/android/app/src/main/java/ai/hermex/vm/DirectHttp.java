package ai.hermex.vm;

import java.io.EOFException;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.NoRouteToHostException;
import java.net.ProtocolException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.TimeUnit;
import okhttp3.Call;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okio.ByteString;

/**
 * The phone's half of the bridge's direct path. The ticket's secret signs each
 * request and is never sent; the answer's signature shows that it came from the
 * bridge. So a wrong host at the same address learns nothing and is refused.
 */
final class DirectHttp {
    private static final long PROBE_MILLIS = 2_000;
    private static final long SILENCE_MILLIS = 10_000;
    private static final long PROGRESS_NANOS = 200_000_000L;
    private static final SecureRandom RANDOM = new SecureRandom();

    interface Progress { void bytes(long count); }

    /** Something else than the bridge answered. */
    static final class WrongHostException extends IOException { }

    /**
     * Names what stopped a request, for the app to explain. Java has no types
     * for most of these; the names of the system's errors are in the messages.
     */
    static String code(Throwable error) {
        for (Throwable cause = error; cause != null; cause = cause.getCause()) {
            String text = String.valueOf(cause.getMessage());
            if (cause instanceof WrongHostException || cause instanceof ProtocolException) return "wrong-host";
            if (cause instanceof InterruptedIOException || text.contains("ETIMEDOUT")) return "no-answer";
            if (text.contains("EPERM") || text.contains("EACCES")) return "not-allowed";
            if (text.contains("ECONNREFUSED") || text.contains("Connection refused")) return "refused";
            if (cause instanceof NoRouteToHostException || text.contains("No route to host") || text.contains("Network is unreachable")) return "no-route";
        }
        return "failed";
    }

    private final OkHttpClient client;
    private final HttpUrl base;
    private final String ticket;
    private final ByteString secret;
    private volatile Call call;
    private volatile boolean cancelled;

    DirectHttp(OkHttpClient client, HttpUrl base, String ticket, String secret) {
        if (!ticket.matches("[0-9a-f]{32}") || !secret.matches("[0-9a-f]{64}")) throw new IllegalArgumentException();
        this.client = client.newBuilder().followRedirects(false).retryOnConnectionFailure(false)
                .connectTimeout(PROBE_MILLIS, TimeUnit.MILLISECONDS)
                .readTimeout(SILENCE_MILLIS, TimeUnit.MILLISECONDS)
                .writeTimeout(SILENCE_MILLIS, TimeUnit.MILLISECONDS).build();
        this.base = base;
        this.ticket = ticket;
        this.secret = ByteString.decodeHex(secret);
    }

    /** Only a literal address in fd00::/8 is a mesh address; nothing is looked up. */
    static Inet6Address meshAddress(String host) {
        if (host == null || !host.matches("[0-9A-Fa-f:]*:[0-9A-Fa-f:]*")) throw new IllegalArgumentException("Not a mesh address");
        try {
            InetAddress address = InetAddress.getByName(host);
            if (address instanceof Inet6Address && (address.getAddress()[0] & 0xff) == 0xfd) return (Inet6Address) address;
        } catch (IOException e) {
            // Falls through.
        }
        throw new IllegalArgumentException("Not a mesh address");
    }

    static HttpUrl meshUrl(String host, int port) {
        return new HttpUrl.Builder().scheme("http").host(meshAddress(host).getHostAddress()).port(port).build();
    }

    void probe() throws IOException {
        OkHttpClient quick = client.newBuilder().callTimeout(PROBE_MILLIS, TimeUnit.MILLISECONDS).build();
        try (Response response = send(quick, "GET", "/v1/hello", null)) {
            expect(response, 204);
        }
    }

    /** Appends to the partial file until it has `size` bytes. */
    void download(File part, long offset, long size, Progress progress) throws IOException {
        if (offset < 0 || offset >= size || part.length() != offset) throw new IOException("Unexpected partial file");
        try (Response response = send(client, "GET", "/v1/file?from=" + offset, null)) {
            expect(response, 200);
            if (response.body().contentLength() != size - offset) throw new IOException("Unexpected length");
            byte[] buffer = new byte[64 * 1024];
            long done = offset;
            long told = System.nanoTime();
            try (InputStream input = response.body().byteStream(); FileOutputStream output = new FileOutputStream(part, true)) {
                for (int count; (count = input.read(buffer)) != -1; ) {
                    output.write(buffer, 0, count);
                    done += count;
                    if (System.nanoTime() - told < PROGRESS_NANOS) continue;
                    told = System.nanoTime();
                    progress.bytes(done);
                }
            }
            if (done != size) throw new EOFException();
        }
    }

    void upload(int first, byte[] body) throws IOException {
        try (Response response = send(client, "PUT", "/v1/chunks?from=" + first, RequestBody.create(body))) {
            expect(response, 204);
        }
    }

    void cancel() {
        cancelled = true;
        Call running = call;
        if (running != null) running.cancel();
    }

    private Response send(OkHttpClient http, String method, String path, RequestBody body) throws IOException {
        byte[] random = new byte[16];
        RANDOM.nextBytes(random);
        String nonce = ByteString.of(random).hex();
        Request request = new Request.Builder().url(base.resolve(path)).method(method, body)
                .header("Authorization", "Hermex " + ticket + ":" + nonce + ":" + sign(method + "\n" + path + "\n" + nonce).hex())
                .header("Accept-Encoding", "identity").build();
        call = http.newCall(request);
        if (cancelled) throw new IOException("Cancelled");
        Response response = call.execute();
        String proof = response.header("X-Hermex-Proof", "");
        if (MessageDigest.isEqual(sign("answer\n" + nonce).hex().getBytes(), proof.getBytes())) return response;
        response.close();
        throw new WrongHostException();
    }

    private ByteString sign(String text) {
        return ByteString.encodeUtf8(text).hmacSha256(secret);
    }

    private static void expect(Response response, int code) throws IOException {
        if (response.code() != code) throw new IOException("HTTP " + response.code());
    }
}
