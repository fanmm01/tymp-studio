package studio.tymp.mobile;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebSettings;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TympFileBridgePlugin.class);
        registerPlugin(TympSecureStoragePlugin.class);
        super.onCreate(savedInstanceState);

        // Android 15/16 (targetSdk 35/36) enforces edge-to-edge by default; apply system bar,
        // display cutout, and IME insets to the root container so TopBar & StatusBar never collide
        // with the status clock or bottom gesture pill.
        View root = findViewById(android.R.id.content);
        if (root != null) {
            root.setBackgroundColor(Color.parseColor("#0d0f13"));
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
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
    }
}
