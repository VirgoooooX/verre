package io.github.virgooooox.verre;

import android.annotation.SuppressLint;
import android.annotation.TargetApi;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.text.InputType;
import android.util.TypedValue;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsAnimation;
import android.view.WindowInsetsController;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.window.BackEvent;
import android.window.OnBackAnimationCallback;
import android.window.OnBackInvokedDispatcher;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URI;
import java.net.URISyntaxException;
import java.security.GeneralSecurityException;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    private static final int PICK_FILE = 1;
    private static final String SERVER_KEY = "server";
    private static final String READ_PAGE_COLOR = """
            (() => {
              if (!document.body || !window.verreAndroidAppearance) return;
              const canvas = document.createElement('canvas');
              canvas.width = canvas.height = 1;
              const ctx = canvas.getContext('2d', {willReadFrequently: true});
              if (!ctx) return;
              let previous;
              const update = () => {
                ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
                ctx.fillRect(0, 0, 1, 1);
                const rgb = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
                const color = '#' + rgb.map(n => n.toString(16).padStart(2, '0')).join('');
                if (color !== previous) window.verreAndroidAppearance.postMessage(previous = color);
              };
              update();
              new MutationObserver(update).observe(document.documentElement, {
                attributes: true, attributeFilter: ['class', 'style']
              });
            })()
            """;

    private FrameLayout root;
    private final ExecutorService pairingWorker = Executors.newSingleThreadExecutor();
    private WebView web;
    private View status;
    private String origin;
    private String retryUrl;
    private ValueCallback<Uri[]> fileSelection;
    private boolean pickingFile;
    private boolean handlingBack;
    private boolean edgeSwipe;
    private WindowInsetsAnimation imeAnimation;
    private float swipeX;
    private float swipeY;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        root = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 30) {
            setupInsets();
        }
        setContentView(root);
        applyNativeColor();
        if (Build.VERSION.SDK_INT >= 34) {
            setupGestureBack();
        } else if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, () -> handleBack(false));
        }
        origin = getPreferences(MODE_PRIVATE).getString(SERVER_KEY, "");
        if (origin.isEmpty()) {
            showStatus("Connect to your Verre X host", false);
            editServer();
        } else {
            connect(origin + "/");
        }
    }

    @TargetApi(30)
    private void setupInsets() {
        var window = getWindow();
        window.setDecorFitsSystemWindows(false);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);
        window.setStatusBarContrastEnforced(false);
        window.setNavigationBarContrastEnforced(false);

        int types = WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime();
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (imeAnimation == null) applyInsets(insets.getInsets(types));
            return new WindowInsets.Builder(insets).setInsets(types, Insets.NONE)
                    .setVisible(WindowInsets.Type.ime(), false).build();
        });
        root.setWindowInsetsAnimationCallback(new WindowInsetsAnimation.Callback(
                WindowInsetsAnimation.Callback.DISPATCH_MODE_STOP) {
            @Override
            public void onPrepare(WindowInsetsAnimation animation) {
                if ((animation.getTypeMask() & WindowInsets.Type.ime()) != 0) imeAnimation = animation;
            }

            @Override
            public WindowInsets onProgress(WindowInsets insets, List<WindowInsetsAnimation> running) {
                applyInsets(insets.getInsets(types));
                return insets;
            }

            @Override
            public void onEnd(WindowInsetsAnimation animation) {
                if (animation == imeAnimation) {
                    imeAnimation = null;
                    root.requestApplyInsets();
                }
            }
        });
    }

    @TargetApi(30)
    private void applyInsets(Insets padding) {
        if (root.getPaddingLeft() != padding.left || root.getPaddingTop() != padding.top
                || root.getPaddingRight() != padding.right || root.getPaddingBottom() != padding.bottom) {
            root.setPadding(padding.left, padding.top, padding.right, padding.bottom);
        }
    }

    @TargetApi(34)
    private void setupGestureBack() {
        getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, new OnBackAnimationCallback() {
                    private boolean fromLeft;

                    @Override
                    public void onBackStarted(BackEvent event) {
                        fromLeft = event.getSwipeEdge() == BackEvent.EDGE_LEFT;
                    }

                    @Override
                    public void onBackCancelled() {
                        fromLeft = false;
                    }

                    @Override
                    public void onBackInvoked() {
                        boolean openSidebar = fromLeft;
                        fromLeft = false;
                        handleBack(openSidebar);
                    }
                });
    }

    private void editServer() {
        EditText address = new EditText(this);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        if (Build.VERSION.SDK_INT >= 26) {
            address.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        }
        address.setHint("https://verre.example.net");
        address.setText(origin);
        address.setSelectAllOnFocus(true);
        FrameLayout field = new FrameLayout(this);
        field.setPadding(dp(24), dp(8), dp(24), 0);
        field.addView(address);
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("Verre X host")
                .setMessage("Paste the pairing link or address from Remote access on your Verre X host.")
                .setView(field)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton("Connect", null)
                .create();
        dialog.show();
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(button -> {
            String url = address.getText().toString().trim();
            if (!url.contains("://")) {
                url = "https://" + url;
            }
            String selected = serverOrigin(url);
            if (selected == null || (url.startsWith("http://") && !isPrivateIpv4(Uri.parse(url).getHost()))) {
                address.setError("Enter an HTTPS URL or a private LAN IPv4 address with http://.");
                return;
            }
            if (selected.startsWith("http://")) {
                String destination = url;
                new AlertDialog.Builder(this)
                        .setTitle("Connect over local HTTP?")
                        .setMessage("This connection is unencrypted. Use it only on your trusted private network.")
                        .setNegativeButton(android.R.string.cancel, null)
                        .setPositiveButton("Connect", (warning, which) -> {
                            dialog.dismiss();
                            saveServer(selected, destination);
                        }).show();
                return;
            }
            dialog.dismiss();
            saveServer(selected, url);
        });
    }

    private void saveServer(String selected, String url) {
        origin = selected;
        getPreferences(MODE_PRIVATE).edit().putString(SERVER_KEY, selected).apply();
        connect(url);
    }

    private void connect(String url) {
        destroyWebView();
        hideStatus();
        retryUrl = url;
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new HostPageClient());
        web.setWebChromeClient(new HostChromeClient());
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "verreAndroidAppearance", Collections.singleton(origin),
                    (view, message, source, mainFrame, reply) -> {
                        if (mainFrame && view == web && status == null
                                && origin.equals(serverOrigin(source.toString()))) {
                            String color = message.getType() == WebMessageCompat.TYPE_STRING
                                    ? message.getData() : null;
                            if (color != null && color.matches("#[0-9a-f]{6}")) {
                                applyPageColor(Color.parseColor(color));
                            }
                        }
                    });
            if (origin.startsWith("http://") && isPrivateIpv4(Uri.parse(origin).getHost())) {
                attachPairingStorage();
            }
        }
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        root.requestApplyInsets();
        web.loadUrl(url);
    }

    private void attachPairingStorage() {
        String host = origin;
        var store = new PairedSessionStore(getSharedPreferences("paired-sessions", MODE_PRIVATE));
        WebViewCompat.addWebMessageListener(web, "verreAndroidSession", Collections.singleton(host),
                (view, message, source, mainFrame, reply) -> {
                    String data = message.getType() == WebMessageCompat.TYPE_STRING ? message.getData() : null;
                    if (!mainFrame || view != web || status != null || !host.equals(origin)
                            || !host.equals(serverOrigin(source.toString())) || data == null || data.length() > 256) {
                        return;
                    }
                    pairingWorker.execute(() -> {
                        String response = pairingResponse(store, host, data);
                        runOnUiThread(() -> {
                            if (view == web && host.equals(origin)) reply.postMessage(response);
                        });
                    });
                });
    }

    private static String pairingResponse(PairedSessionStore store, String host, String data) {
        JSONObject response = new JSONObject();
        try {
            JSONObject request = new JSONObject(data);
            response.put("id", request.getInt("id"));
            String session = request.isNull("session") ? null : request.getString("session");
            if (session != null && !PairedSessionStore.valid(session)) return response.toString();
            switch (request.getString("action")) {
                case "load" -> response.put("session", store.load(host));
                case "save" -> {
                    if (session == null) return response.toString();
                    store.save(host, session);
                }
                case "forget" -> store.forget(host, session);
                default -> { return response.toString(); }
            }
            response.put("ok", true);
        } catch (JSONException | GeneralSecurityException | IOException | IllegalArgumentException ignored) {
            // The web client handles a failed storage request without exposing the credential.
        }
        return response.toString();
    }

    private void applyPageColor(int color) {
        root.setBackgroundColor(color);
        boolean light = Color.luminance(color) >= 0.179f;
        if (Build.VERSION.SDK_INT >= 30) {
            int flags = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            getWindow().getInsetsController().setSystemBarsAppearance(light ? flags : 0, flags);
        } else {
            getWindow().setStatusBarColor(color);
            getWindow().setNavigationBarColor(Build.VERSION.SDK_INT >= 26 || !light ? color : Color.BLACK);
            root.setSystemUiVisibility(light ? View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                    | (Build.VERSION.SDK_INT >= 26 ? View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR : 0) : 0);
        }
    }

    private void applyNativeColor() {
        TypedValue color = new TypedValue();
        getTheme().resolveAttribute(android.R.attr.colorBackground, color, true);
        applyPageColor(color.data);
    }

    private void showStatus(String message, boolean canRetry) {
        hideStatus();
        applyNativeColor();
        if (web != null) {
            web.setVisibility(View.INVISIBLE);
        }
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(android.view.Gravity.CENTER);
        panel.setPadding(dp(24), dp(24), dp(24), dp(24));
        TextView text = new TextView(this);
        text.setText(message);
        text.setTextSize(18);
        panel.addView(text);
        if (canRetry) {
            Button retry = new Button(this);
            retry.setText("Retry");
            retry.setOnClickListener(view -> reload());
            panel.addView(retry);
        }
        Button server = new Button(this);
        server.setText(origin.isEmpty() ? "Set host" : "Change host");
        server.setOnClickListener(view -> editServer());
        panel.addView(server);
        status = panel;
        root.addView(panel, new FrameLayout.LayoutParams(-1, -1));
    }

    private void hideStatus() {
        if (status != null) {
            root.removeView(status);
            status = null;
        }
        if (web != null) {
            web.setVisibility(View.VISIBLE);
        }
    }

    private void reload() {
        if (web != null && status == null) {
            web.reload();
        } else {
            connect(retryUrl == null ? origin + "/" : retryUrl);
        }
    }

    @Override
    @SuppressLint("GestureBackNavigation") // Android 13+ uses OnBackInvokedDispatcher.
    public void onBackPressed() {
        handleBack(false);
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent event) {
        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN -> {
                swipeX = event.getX();
                swipeY = event.getY();
                edgeSwipe = web != null && status == null
                        && swipeX >= root.getPaddingLeft() && swipeX <= root.getPaddingLeft() + dp(80);
            }
            case MotionEvent.ACTION_MOVE -> {
                float vertical = Math.abs(event.getY() - swipeY);
                if (vertical > dp(15) && vertical > Math.abs(event.getX() - swipeX)) {
                    edgeSwipe = false;
                }
            }
            case MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_POINTER_DOWN -> edgeSwipe = false;
            case MotionEvent.ACTION_UP -> {
                if (edgeSwipe && event.getX() - swipeX >= dp(70)
                        && event.getX() - swipeX > Math.abs(event.getY() - swipeY) * 1.5) {
                    edgeSwipe = false;
                    MotionEvent cancel = MotionEvent.obtain(event);
                    cancel.setAction(MotionEvent.ACTION_CANCEL);
                    super.dispatchTouchEvent(cancel);
                    cancel.recycle();
                    handleBack(true);
                    return true;
                }
                edgeSwipe = false;
            }
        }
        return super.dispatchTouchEvent(event);
    }

    private void handleBack(boolean openSidebar) {
        if (web == null || status != null) {
            if (!openSidebar) navigateBack();
            return;
        }
        if (Build.VERSION.SDK_INT >= 30 && root.getRootWindowInsets() != null
                && root.getRootWindowInsets().isVisible(WindowInsets.Type.ime())) {
            getWindow().getInsetsController().hide(WindowInsets.Type.ime());
            return;
        }
        if (handlingBack) return;
        WebView current = web;
        String url = current.getUrl();
        if (url == null || !origin.equals(serverOrigin(url))) {
            if (!openSidebar) navigateBack();
            return;
        }
        handlingBack = true;
        current.evaluateJavascript("""
                !window.dispatchEvent(new CustomEvent('verre:android-back', {
                  cancelable: true, detail: %s
                }))
                """.formatted(openSidebar), handled -> {
                    if (current != web) return;
                    handlingBack = false;
                    if (!openSidebar && !"true".equals(handled) && url.equals(current.getUrl()) && status == null) {
                        navigateBack();
                    }
                });
    }

    private void navigateBack() {
        if (web != null && status == null && web.canGoBack()) {
            web.goBack();
        } else if (origin.isEmpty()) {
            finish();
        } else {
            new AlertDialog.Builder(this)
                    .setTitle("Verre X")
                    .setItems(new String[]{"Reload", "Change host", "Close app"}, (dialog, item) -> {
                        switch (item) {
                            case 0 -> reload();
                            case 1 -> editServer();
                            case 2 -> finish();
                        }
                    })
                    .setNegativeButton(android.R.string.cancel, null)
                    .show();
        }
    }

    private final class HostPageClient extends WebViewClient {
        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (view == web) completeFileSelection(null);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) {
                return false;
            }
            Uri uri = request.getUrl();
            if (origin.equals(serverOrigin(uri.toString()))) {
                return false;
            }
            if (request.hasGesture() && "https".equals(uri.getScheme())
                    && serverOrigin(uri.toString()) != null) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (ActivityNotFoundException error) {
                    android.widget.Toast.makeText(MainActivity.this, "No browser available",
                            android.widget.Toast.LENGTH_SHORT).show();
                }
            }
            return true;
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view == web && request.isForMainFrame()) {
                showStatus("Could not reach the Verre X host.", true);
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request,
                WebResourceResponse response) {
            if (view == web && request.isForMainFrame() && response.getStatusCode() >= 500) {
                showStatus("The Verre X host is temporarily unavailable.", true);
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (view == web && status == null && origin.equals(serverOrigin(url))) {
                retryUrl = origin + "/";
            }
        }

        @Override
        public void onPageCommitVisible(WebView view, String url) {
            if (view == web && status == null && origin.equals(serverOrigin(url))) {
                view.evaluateJavascript(READ_PAGE_COLOR, null);
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view == web) {
                destroyWebView();
                showStatus("The Verre X page stopped. Reload to continue.", true);
            }
            return true;
        }
    }

    private final class HostChromeClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> selection,
                FileChooserParams params) {
            if (pickingFile || view != web || status != null
                    || view.getUrl() == null || !origin.equals(serverOrigin(view.getUrl()))) {
                selection.onReceiveValue(null);
                return true;
            }
            fileSelection = selection;
            Intent intent = params.createIntent();
            intent.setAction(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            try {
                startActivityForResult(intent, PICK_FILE);
                pickingFile = true;
            } catch (ActivityNotFoundException error) {
                completeFileSelection(null);
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == PICK_FILE) {
            pickingFile = false;
            completeFileSelection(result == RESULT_OK && data != null ? selectedFiles(data) : null);
        }
    }

    private Uri[] selectedFiles(Intent data) {
        var clip = data.getClipData();
        Uri[] files = new Uri[clip == null ? 1 : clip.getItemCount()];
        for (int index = 0; index < files.length; index++) {
            Uri file = clip == null ? data.getData() : clip.getItemAt(index).getUri();
            if (file == null || !"content".equals(file.getScheme()) || checkUriPermission(file, Process.myPid(),
                    Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) != PackageManager.PERMISSION_GRANTED) {
                return null;
            }
            files[index] = file;
        }
        return files;
    }

    private void completeFileSelection(Uri[] files) {
        if (fileSelection != null) {
            var selection = fileSelection;
            fileSelection = null;
            selection.onReceiveValue(files);
        }
    }

    @Override
    protected void onDestroy() {
        destroyWebView();
        pairingWorker.shutdown();
        super.onDestroy();
    }

    private void destroyWebView() {
        handlingBack = false;
        completeFileSelection(null);
        if (web != null) {
            root.removeView(web);
            web.destroy();
            web = null;
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private static String serverOrigin(String value) {
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            int port = uri.getPort();
            if ((!"https".equals(scheme) && !"http".equals(scheme)) || uri.getHost() == null
                    || uri.getRawUserInfo() != null || port == 0 || port > 65535) {
                return null;
            }
            boolean defaultPort = port == -1 || ("https".equals(scheme) && port == 443)
                    || ("http".equals(scheme) && port == 80);
            return scheme + "://" + uri.getHost().toLowerCase(java.util.Locale.ROOT)
                    + (defaultPort ? "" : ":" + port);
        } catch (URISyntaxException error) {
            return null;
        }
    }

    private static boolean isPrivateIpv4(String host) {
        if (host == null || !host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) {
            return false;
        }
        String[] octets = host.split("\\.");
        for (String octet : octets) {
            if (Integer.parseInt(octet) > 255 || (octet.length() > 1 && octet.startsWith("0"))) {
                return false;
            }
        }
        int first = Integer.parseInt(octets[0]);
        int second = Integer.parseInt(octets[1]);
        return first == 10 || (first == 172 && second >= 16 && second <= 31)
                || (first == 192 && second == 168);
    }
}
