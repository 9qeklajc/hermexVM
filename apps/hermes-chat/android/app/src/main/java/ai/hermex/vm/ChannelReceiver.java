package ai.hermex.vm;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class ChannelReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (ChannelService.CHECK.equals(action)) {
            ChannelService.alarm(context);
        } else if ((Intent.ACTION_BOOT_COMPLETED.equals(action) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action))
                && ChannelState.load(context) != null && ChannelService.canNotify(context)) {
            ChannelService.scheduleCheck(context);
            ChannelService.requestStart(context);
        }
    }
}
