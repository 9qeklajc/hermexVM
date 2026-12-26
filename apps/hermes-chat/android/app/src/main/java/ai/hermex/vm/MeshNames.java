package ai.hermex.vm;

import java.io.IOException;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.util.Collection;
import java.util.concurrent.CancellationException;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Finds the address of a name inside one VPN. The system's lookup cannot be
 * interrupted, so it has a few threads of its own and callers stop waiting.
 */
final class MeshNames {
    /** The VPN to which a transfer is bound. */
    interface Vpn {
        Collection<InetAddress> dnsServers();
        boolean leadsTo(InetAddress address);
        InetAddress[] lookup(String name) throws IOException;
    }

    static final class NameNotFoundException extends IOException { }

    static final int MAX_THREADS = 4;
    private static final ThreadPoolExecutor THREADS = new ThreadPoolExecutor(MAX_THREADS, MAX_THREADS,
            10, TimeUnit.SECONDS, new LinkedBlockingQueue<>(), work -> {
                Thread thread = new Thread(work, "mesh-names");
                thread.setDaemon(true);
                return thread;
            });
    static { THREADS.allowCoreThreadTimeOut(true); }

    /** Lower-case names ending in .fips; the app's settings let no others pass. */
    static boolean isName(String host) {
        return host != null && host.length() <= 253 && host.matches("([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+fips");
    }

    static boolean isMesh(InetAddress address) {
        return address instanceof Inet6Address && (address.getAddress()[0] & 0xff) == 0xfd;
    }

    static FutureTask<InetAddress> lookup(Vpn vpn, String name) {
        return new FutureTask<>(() -> {
            // For a VPN without a DNS server Android asks the one of the normal network.
            Collection<InetAddress> servers = vpn.dnsServers();
            if (servers.isEmpty()) throw new NameNotFoundException();
            for (InetAddress server : servers) if (!vpn.leadsTo(server)) throw new NameNotFoundException();
            for (InetAddress found : vpn.lookup(name)) if (isMesh(found) && vpn.leadsTo(found)) return found;
            throw new NameNotFoundException();
        });
    }

    /** Runs the lookup and waits; cancelling it from another thread ends the wait at once. */
    static InetAddress await(FutureTask<InetAddress> lookup, long millis) throws IOException {
        THREADS.execute(lookup);
        try {
            return lookup.get(millis, TimeUnit.MILLISECONDS);
        } catch (CancellationException e) {
            throw new IOException("Cancelled");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IOException("Cancelled");
        } catch (ExecutionException | TimeoutException e) {
            throw new NameNotFoundException();
        } finally {
            lookup.cancel(true);
            THREADS.remove(lookup);
        }
    }
}
