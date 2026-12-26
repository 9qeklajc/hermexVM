package ai.hermex.vm;

import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.RouteInfo;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;
import java.net.InetAddress;
import java.net.Proxy;
import java.util.Collection;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;

/**
 * Moves files straight between this phone and the bridge, over a VPN that leads
 * to the private mesh. Every socket is bound to that VPN: when it goes away the
 * transfer fails, and nothing is sent into another network instead.
 */
@CapacitorPlugin(name = "Direct")
public class DirectPlugin extends Plugin {
    private interface Work { void run(DirectHttp http) throws IOException; }

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, DirectHttp> running = new ConcurrentHashMap<>();
    private Network boundTo;
    private OkHttpClient bound;

    @Override protected void handleOnDestroy() {
        for (DirectHttp http : running.values()) http.cancel();
        executor.shutdown();
    }

    @PluginMethod public void network(PluginCall call) {
        Network vpn = vpn(null);
        call.resolve(new JSObject().put("network", vpn == null ? null : Long.toString(vpn.getNetworkHandle())));
    }

    @PluginMethod public void probe(PluginCall call) {
        run(call, DirectHttp::probe);
    }

    @PluginMethod public void download(PluginCall call) {
        run(call, http -> {
            File part = ChannelPlugin.attachment(getContext(), call.getString("path"));
            String ticket = call.getString("ticket");
            http.download(part, number(call, "offset"), number(call, "sizeBytes"), bytes ->
                    notifyListeners("progress", new JSObject().put("ticket", ticket).put("bytes", bytes)));
        });
    }

    @PluginMethod public void upload(PluginCall call) {
        run(call, http -> http.upload((int) number(call, "first"), Base64.decode(call.getString("contentBase64", ""), Base64.DEFAULT)));
    }

    @PluginMethod public void cancel(PluginCall call) {
        DirectHttp http = running.get(call.getString("ticket", ""));
        if (http != null) http.cancel();
        call.resolve();
    }

    private void run(PluginCall call, Work work) {
        String ticket = call.getString("ticket", "");
        DirectHttp http;
        try {
            String host = call.getString("host");
            int port = (int) number(call, "port");
            boolean named = MeshNames.isName(host);
            Network vpn = vpn(named ? null : DirectHttp.meshAddress(host));
            if (vpn == null) {
                call.reject("The direct path is not available", vpn(null) == null ? "no-vpn" : "no-route");
                return;
            }
            HttpUrl base = named ? new HttpUrl.Builder().scheme("http").host(host).port(port).build() : DirectHttp.meshUrl(host, port);
            http = new DirectHttp(client(vpn), base, named ? names(vpn) : null, ticket, call.getString("secret", ""));
        } catch (IllegalArgumentException e) {
            call.reject("The direct path is not available");
            return;
        }
        // Registered here, on the plugin thread, so that a later cancel always finds it.
        running.put(ticket, http);
        executor.execute(() -> {
            try {
                work.run(http);
                call.resolve();
            } catch (IOException | IllegalArgumentException e) {
                call.reject("The direct transfer stopped", DirectHttp.code(e));
            } finally {
                running.remove(ticket, http);
            }
        });
    }

    /** Looks names up in this VPN only. */
    private MeshNames.Vpn names(Network vpn) {
        ConnectivityManager manager = getContext().getSystemService(ConnectivityManager.class);
        return new MeshNames.Vpn() {
            @Override public Collection<InetAddress> dnsServers() {
                LinkProperties link = manager.getLinkProperties(vpn);
                return link == null ? Collections.emptyList() : link.getDnsServers();
            }
            @Override public boolean leadsTo(InetAddress address) {
                LinkProperties link = manager.getLinkProperties(vpn);
                return link != null && DirectPlugin.leadsTo(link, address);
            }
            @Override public InetAddress[] lookup(String name) throws IOException { return vpn.getAllByName(name); }
        };
    }

    /** One client per VPN, so that its connections are used again but never cross networks. */
    private synchronized OkHttpClient client(Network vpn) {
        if (!vpn.equals(boundTo)) {
            if (bound != null) bound.connectionPool().evictAll();
            bound = new OkHttpClient.Builder().socketFactory(vpn.getSocketFactory()).proxy(Proxy.NO_PROXY).build();
            boundTo = vpn;
        }
        return bound;
    }

    /** A VPN with an own address in fd00::/8 and, if an address is given, a route to it. */
    private Network vpn(InetAddress address) {
        ConnectivityManager manager = getContext().getSystemService(ConnectivityManager.class);
        if (manager == null) return null;
        for (Network network : manager.getAllNetworks()) {
            NetworkCapabilities capabilities = manager.getNetworkCapabilities(network);
            LinkProperties link = manager.getLinkProperties(network);
            if (capabilities == null || link == null || !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            if (inMesh(link) && (address == null || leadsTo(link, address))) return network;
        }
        return null;
    }

    private static boolean inMesh(LinkProperties link) {
        for (LinkAddress own : link.getLinkAddresses())
            if (MeshNames.isMesh(own.getAddress())) return true;
        return false;
    }

    private static boolean leadsTo(LinkProperties link, InetAddress address) {
        for (RouteInfo route : link.getRoutes()) if (route.matches(address)) return true;
        return false;
    }

    private static long number(PluginCall call, String name) {
        Object value = call.getData().opt(name);
        if (!(value instanceof Number)) throw new IllegalArgumentException();
        return ((Number) value).longValue();
    }
}
