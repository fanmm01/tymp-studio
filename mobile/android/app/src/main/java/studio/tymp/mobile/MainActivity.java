package studio.tymp.mobile;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.res.Configuration;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.NonNull;
import androidx.core.content.pm.PackageInfoCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Wave 6 Web OTA Watchdog: runs BEFORE Capacitor Bridge initializes WebView so any
        // crash-looping OTA bundle (>= 2 unconfirmed launches) or stale OTA after APK upgrade
        // is rolled back to immutable built-in assets/public synchronously.
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            long verCode = PackageInfoCompat.getLongVersionCode(pi);
            WebOtaManager.checkWatchdogBeforeBridgeInit(this, verCode);
        } catch (Exception ignored) {
        }

        registerPlugin(TympFileBridgePlugin.class);
        registerPlugin(TympSecureStoragePlugin.class);
        registerPlugin(TympSystemBarsPlugin.class);
        registerPlugin(TympAppUpdaterPlugin.class);
        registerPlugin(TympSvsPlugin.class);
        super.onCreate(savedInstanceState);

        // Android 15/16 (targetSdk 35/36) enforces edge-to-edge by default; apply system bar,
        // display cutout, and IME insets to the root container so TopBar & StatusBar never collide
        // with the status clock or bottom gesture pill. Colors & light/dark icon polarity are
        // loaded from SharedPreferences so Day / Night / System theme takes effect on frame 0.
        View root = findViewById(android.R.id.content);
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        TympSystemBarsPlugin.applySavedOrDefault(this, webView, root, null);
        if (root != null) {
            ViewCompat.setOnApplyWindowInsetsListener(root, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars()
                        | WindowInsetsCompat.Type.displayCutout()
                        | WindowInsetsCompat.Type.ime()
                );
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(root);
        }

        // Keep https://localhost as the WebView origin so Secure Context APIs (AudioWorklet, OPFS,
        // WebCrypto) work in full, while permitting mixed-content fetches strictly to hosts explicitly
        // whitelisted in res/xml/network_security_config.xml (localhost, 127.0.0.1, 10.0.2.2, and the
        // default headless server 154.8.155.71). All other public hosts remain blocked from cleartext
        // HTTP by Android's <base-config cleartextTrafficPermitted="false">.
        if (webView != null) {
            webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        handleUpdateNotificationIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleUpdateNotificationIntent(intent);
    }

    private void handleUpdateNotificationIntent(Intent intent) {
        if (intent != null && intent.getBooleanExtra(TympUpdateDownloadService.EXTRA_OPEN_UPDATE_MODAL, false)) {
            intent.removeExtra(TympUpdateDownloadService.EXTRA_OPEN_UPDATE_MODAL);
            TympAppUpdaterPlugin.notifyOpenUpdateModalRequested();
        }
    }

    @Override
    public void onConfigurationChanged(@NonNull Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        View root = findViewById(android.R.id.content);
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        TympSystemBarsPlugin.applySavedOrDefault(this, webView, root, newConfig);
    }
}
