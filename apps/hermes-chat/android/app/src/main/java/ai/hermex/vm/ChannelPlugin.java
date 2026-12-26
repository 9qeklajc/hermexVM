package ai.hermex.vm;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.WindowManager;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import okio.ByteString;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

@CapacitorPlugin(name = "Channel")
public class ChannelPlugin extends Plugin {
    @Override public void load() {
        takeTap(getActivity().getIntent());
    }

    @Override protected void handleOnNewIntent(Intent intent) {
        takeTap(intent);
    }

    private void takeTap(Intent intent) {
        if (intent == null || !ChannelService.OPEN.equals(intent.getAction())) return;
        String bridge = intent.getStringExtra(ChannelService.BRIDGE);
        String client = intent.getStringExtra(ChannelService.CLIENT);
        String channel = intent.getStringExtra(ChannelService.CHANNEL);
        intent.setAction(null).setData(null).removeExtra(ChannelService.BRIDGE);
        intent.removeExtra(ChannelService.CLIENT);
        intent.removeExtra(ChannelService.CHANNEL);
        ChannelState state = ChannelState.load(getContext());
        if (state == null || !state.bridge.equals(bridge) || !state.client.equals(client)) return;
        // Retained until the app listens, so a tap that starts the app arrives too.
        notifyListeners("channelTap", new JSObject().put("bridgePubkey", bridge).put("clientPubkey", client)
                .put("channel", channel), true);
    }

    @PluginMethod public void start(PluginCall call) {
        try {
            ChannelState state = ChannelState.fromJson(call.getData());
            JSONObject seen = call.getObject("seen");
            String storeId = seen == null ? null : seen.getString("storeId");
            long seq = seen == null ? 0 : sequence(seen);
            if (seen != null && !validSeen(storeId, seq)) throw new IllegalArgumentException();
            Context context = getContext();
            if (!ChannelService.canNotify(context)) {
                call.reject("Channel notifications are blocked");
                return;
            }
            ChannelState.save(context, state, storeId, seq,
                    ChannelReplay.positions(seen == null ? null : seen.optJSONObject("channels")));
            if (!ChannelService.requestStart(context)) {
                call.reject("Android did not allow the channel service to start");
                return;
            }
            call.resolve();
        } catch (JSONException | IllegalArgumentException | IllegalStateException e) {
            call.reject("Could not configure channel notifications");
        }
    }

    @PluginMethod public void stop(PluginCall call) {
        try {
            try {
                ChannelState.stop(getContext());
            } finally {
                ChannelService.stop(getContext());
            }
            call.resolve();
        } catch (IllegalStateException e) {
            call.reject("Could not clear channel notifications");
        }
    }

    /** Forget one identity's notification state, or everything when no identity is given. */
    @PluginMethod public void forget(PluginCall call) {
        Context context = getContext();
        try {
            ChannelState.forget(context, call.getString("bridgePubkey"), call.getString("clientPubkey"));
            if (ChannelState.load(context) == null) ChannelService.stop(context);
            call.resolve();
        } catch (IllegalStateException e) {
            call.reject("Could not clear channel notifications");
        }
    }

    @PluginMethod public void setSeen(PluginCall call) {
        String storeId = call.getString("storeId");
        long seq = sequence(call.getData());
        if (!validSeen(storeId, seq)) {
            call.reject("Invalid channel position");
            return;
        }
        try {
            ChannelService.cancelAlerts(getContext(), ChannelState.setSeen(getContext(), storeId, seq,
                    ChannelReplay.positions(call.getData().optJSONObject("channels"))));
            call.resolve();
        } catch (IllegalStateException e) {
            call.reject("Could not save channel position");
        }
    }

    @PluginMethod public void showApproval(PluginCall call) {
        ChannelState state = ChannelState.load(getContext());
        String bridge = call.getString("bridgePubkey");
        String client = call.getString("clientPubkey");
        JSONObject notice = call.getObject("notice");
        Approval approval = state == null || notice == null || !state.bridge.equals(bridge) || !state.client.equals(client)
                ? null : Approval.parse(bridge, client, notice, SystemClock.elapsedRealtime());
        // Channels are read by the service itself.
        if (approval != null && approval.channel == null) ChannelService.showApproval(approval);
        call.resolve();
    }

    @PluginMethod public void settleApprovals(PluginCall call) {
        List<String> ids = new ArrayList<>();
        JSONArray given = call.getData().optJSONArray("ids");
        for (int i = 0; given != null && i < given.length(); i++) ids.add(given.optString(i));
        ChannelService.settleApprovals(getContext(), ids);
        call.resolve();
    }

    private static long sequence(JSONObject data) {
        Object value = data.opt("seq");
        return value instanceof Integer || value instanceof Long ? ((Number) value).longValue() : -1;
    }

    private static boolean validSeen(String storeId, long seq) {
        return ChannelDoorbell.validStoreId(storeId) && seq >= 0 && seq <= ChannelDoorbell.MAX_SEQ;
    }

    @PluginMethod public void status(PluginCall call) {
        Context context = getContext();
        PowerManager manager = context.getSystemService(PowerManager.class);
        JSObject result = new JSObject().put("notificationsAllowed", ChannelService.canNotify(context))
                .put("unrestricted", manager != null && manager.isIgnoringBatteryOptimizations(context.getPackageName()));
        ChannelState state = ChannelState.load(context);
        if (state != null) result.put("bridgePubkey", state.bridge).put("clientPubkey", state.client);
        call.resolve(result);
    }

    @PluginMethod public void requestBatteryExemption(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                .setData(Uri.fromParts("package", getContext().getPackageName(), null));
        launch(call, intent, "Could not open Android battery settings");
    }

    /** Talk ends when the screen turns off, and nobody touches it while talking. */
    @PluginMethod public void keepScreenOn(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        getActivity().runOnUiThread(() -> {
            if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            call.resolve();
        });
    }

    @PluginMethod public void hashFile(PluginCall call) {
        try {
            File file = attachment(getContext(), call.getString("path"));
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[32 * 1024];
            try (FileInputStream input = new FileInputStream(file)) {
                for (int count; (count = input.read(buffer)) != -1;) hash.update(buffer, 0, count);
            }
            call.resolve(new JSObject().put("sha256", ByteString.of(hash.digest()).hex()));
        } catch (GeneralSecurityException | IOException | IllegalArgumentException e) {
            call.reject("Could not verify the channel attachment");
        }
    }

    @PluginMethod public void openFile(PluginCall call) {
        try {
            File file = attachment(getContext(), call.getString("path"));
            if (file.getName().startsWith(".")) throw new IllegalArgumentException();
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            String mime = call.getString("mimeType", "");
            if (!mime.matches("[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+")) mime = "application/octet-stream";
            launch(call, new Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "No app could open this file");
        } catch (IOException | IllegalArgumentException e) {
            call.reject("Could not open the channel attachment");
        }
    }

    static File attachment(Context context, String path) throws IOException {
        if (path == null || !path.matches("channel/[0-9a-f]{64}-[0-9a-f]{64}/[0-9a-f]{64}-[0-9]{1,9}/[A-Za-z0-9._ -]{1,126}")) throw new IllegalArgumentException();
        File cache = context.getCacheDir();
        File root = new File(cache, "channel").getCanonicalFile();
        File file = new File(cache, path).getCanonicalFile();
        if (!file.getPath().startsWith(root.getPath() + File.separator) || !file.isFile()) throw new IllegalArgumentException();
        return file;
    }

    private void launch(PluginCall call, Intent intent, String error) {
        getActivity().runOnUiThread(() -> {
            try {
                getActivity().startActivity(intent);
                call.resolve();
            } catch (RuntimeException e) {
                call.reject(error);
            }
        });
    }
}
