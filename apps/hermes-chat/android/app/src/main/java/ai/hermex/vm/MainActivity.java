package ai.hermex.vm;

import android.os.Bundle;

import androidx.core.view.WindowCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static volatile boolean foreground;

    static boolean inForeground() { return foreground; }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(ChannelPlugin.class);
        registerPlugin(DirectPlugin.class);
        registerPlugin(SpeechPlugin.class);
        if (BuildConfig.WAKE_WORD) registerPlugin(WakePlugin.class);
        super.onCreate(savedInstanceState);

        // hermexVM manages its own safe-area padding in CSS, but Android 15
        // otherwise forces the entire WebView behind the status/navigation
        // bars. Keep the WebView inside the system-bar content area so the
        // conversation header never covers the clock or battery indicators.
        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
    }

    @Override public void onResume() {
        foreground = true;
        super.onResume();
    }

    @Override public void onPause() {
        foreground = false;
        super.onPause();
    }
}
