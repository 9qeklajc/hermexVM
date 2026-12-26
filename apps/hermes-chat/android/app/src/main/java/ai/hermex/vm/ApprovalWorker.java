package ai.hermex.vm;

import android.annotation.SuppressLint;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Runs approvals.html without a window, so that the service can use the app's own
 * authenticated connection while the app is closed. The page comes from the APK
 * only, on an origin of its own, and can load nothing else. Main thread only.
 */
final class ApprovalWorker {
    interface Listener {
        /** The account in use now, as JSON, or empty. */
        String account();
        void saveCursor(String storeId, long seq);
        void opened(int token, JSONArray approvals, List<String> asking);
        void failed(int token);
        void answered(String id, String result);
        void gone();
    }

    private static final String HOST = "approvals.localhost";
    private final Context context;
    private final Handler main;
    private final Listener listener;
    private final List<String> waiting = new ArrayList<>();
    /** Answers the page has not been given yet, so they certainly did not leave. */
    private final List<String> held = new ArrayList<>();
    private WebView page;
    private boolean ready;

    ApprovalWorker(Context context, Handler main, Listener listener) {
        this.context = context;
        this.main = main;
        this.listener = listener;
    }

    void read(int token, long after) {
        if (!run("hermexApprovals.read(" + token + "," + after + ")")) main.post(() -> listener.failed(token));
    }

    void answer(Approval approval, String choice, long after, long now) {
        boolean taken = run("hermexApprovals.answer(JSON.parse(" + JSONObject.quote(approval.notice(now)) + "),"
                + JSONObject.quote(choice) + "," + after + ")");
        if (!taken) main.post(() -> listener.answered(approval.id, "unsent"));
        else if (!ready) held.add(approval.id);
    }

    private boolean run(String script) {
        if (page == null && !open()) return false;
        if (ready) page.evaluateJavascript(script, null);
        else waiting.add(script);
        return true;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private boolean open() {
        // A broken WebView can end the whole process, and with it every notification.
        if (!ChannelState.pageLoading(context, true)) return false;
        WebView view;
        try {
            view = new WebView(context);
        } catch (RuntimeException e) {
            ChannelState.pageLoading(context, false);
            return false; // The WebView is being updated, or is missing.
        }
        page = view;
        view.getSettings().setJavaScriptEnabled(true);
        view.getSettings().setAllowFileAccess(false);
        view.getSettings().setAllowContentAccess(false);
        view.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView web, WebResourceRequest request) {
                return asset(request.getUrl());
            }
            @Override public boolean shouldOverrideUrlLoading(WebView web, WebResourceRequest request) { return true; }
            @Override public boolean onRenderProcessGone(WebView web, RenderProcessGoneDetail detail) {
                if (web == page) {
                    List<String> unsent = new ArrayList<>(held);
                    close();
                    for (String id : unsent) listener.answered(id, "unsent");
                    listener.gone();
                }
                return true;
            }
        });
        view.addJavascriptInterface(new Host(view), "hermexHost");
        view.loadUrl("http://" + HOST + "/approvals.html");
        return true;
    }

    private WebResourceResponse asset(Uri url) {
        String path = url.getPath();
        if (HOST.equals(url.getHost()) && path != null && path.matches("/approvals\\.html|/assets/[A-Za-z0-9_.-]+\\.js")) {
            try {
                return new WebResourceResponse(path.endsWith(".js") ? "text/javascript" : "text/html", "utf-8",
                        context.getAssets().open("public" + path));
            } catch (IOException ignored) {
                // Answered below.
            }
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", Collections.emptyMap(),
                new ByteArrayInputStream(new byte[0]));
    }

    void close() {
        WebView view = page;
        if (view != null && !ready) ChannelState.pageLoading(context, false);
        page = null;
        ready = false;
        waiting.clear();
        held.clear();
        if (view != null) view.destroy();
    }

    /** Called by the page on a thread of the WebView. */
    private final class Host {
        private final WebView view;
        Host(WebView view) { this.view = view; }

        private void later(Runnable action) {
            main.post(() -> { if (view == page) action.run(); });
        }

        @JavascriptInterface public String account() { return listener.account(); }
        @JavascriptInterface public void saveCursor(String storeId, double seq) {
            later(() -> listener.saveCursor(storeId, (long) seq));
        }
        @JavascriptInterface public void opened(int token, String json) {
            later(() -> {
                try {
                    JSONObject open = new JSONObject(json);
                    JSONArray channels = open.getJSONArray("asking");
                    List<String> asking = new ArrayList<>();
                    for (int i = 0; i < channels.length(); i++) asking.add(channels.getString(i));
                    listener.opened(token, open.getJSONArray("approvals"), asking);
                } catch (JSONException e) {
                    listener.failed(token);
                }
            });
        }
        @JavascriptInterface public void failed(int token) { later(() -> listener.failed(token)); }
        @JavascriptInterface public void answered(String id, String result) { later(() -> listener.answered(id, result)); }
        @JavascriptInterface public void ready() {
            later(() -> {
                ready = true;
                ChannelState.pageLoading(context, false);
                held.clear();
                for (String script : waiting) view.evaluateJavascript(script, null);
                waiting.clear();
            });
        }
    }
}
