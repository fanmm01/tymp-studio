package studio.tymp.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.webkit.WebView;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Native Android system-bar & edge-to-edge root inset background synchronizer.
 * <p>
 * On Android 15/16 (targetSdk 35/36) edge-to-edge mode, {@code StatusBar.setBackgroundColor}
 * no longer tints the top status bar or bottom gesture bar insets — the visible color comes
 * from the {@code android.R.id.content} root container padding background. This plugin updates
 * that background, legacy status/nav bar colors (API &lt; 35), WebView background, and
 * light/dark icon polarity together, and persists them in SharedPreferences so cold launches
 * match Day / Night / System theme from frame 0 without flashing black or white.
 */
@CapacitorPlugin(name = "TympSystemBars")
public class TympSystemBarsPlugin extends Plugin {
    private static final String PREF_NAME = "tymp_studio_ui_prefs";
    private static final String KEY_MODE = "theme_mode";
    private static final String KEY_BG = "bg_color";
    private static final String KEY_NAV_BG = "nav_bg_color";
    private static final String KEY_IS_LIGHT = "is_light";
    private static final String KEY_LIGHT_BG = "light_bg_color";
    private static final String KEY_LIGHT_NAV_BG = "light_nav_bg_color";
    private static final String KEY_DARK_BG = "dark_bg_color";
    private static final String KEY_DARK_NAV_BG = "dark_nav_bg_color";

    private static final String DEFAULT_DARK_BG = "#181c24";
    private static final String DEFAULT_LIGHT_BG = "#f2eee6";

    private static int parseColorSafe(String raw, String fallback) {
        try {
            if (raw != null && !raw.trim().isEmpty()) {
                return Color.parseColor(raw.trim());
            }
        } catch (IllegalArgumentException ignored) {
            // fall through to default
        }
        return Color.parseColor(fallback);
    }

    private static boolean isSystemLight(Configuration cfg) {
        if (cfg == null) return false;
        int night = cfg.uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return night == Configuration.UI_MODE_NIGHT_NO;
    }

    /**
     * Immediately applies the persisted theme colors & bar icon style during cold launch
     * or system dark-mode configuration change.
     */
    public static void applySavedOrDefault(Activity activity, WebView webView, View root, Configuration overrideConfig) {
        if (activity == null) return;
        SharedPreferences sp = activity.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
        String mode = sp.getString(KEY_MODE, "dark");
        boolean isLight;
        String bgHex;
        String navBgHex;
        if ("system".equals(mode)) {
            Configuration cfg = overrideConfig != null ? overrideConfig : activity.getResources().getConfiguration();
            isLight = isSystemLight(cfg);
            if (isLight) {
                bgHex = sp.getString(KEY_LIGHT_BG, DEFAULT_LIGHT_BG);
                navBgHex = sp.getString(KEY_LIGHT_NAV_BG, bgHex);
            } else {
                bgHex = sp.getString(KEY_DARK_BG, DEFAULT_DARK_BG);
                navBgHex = sp.getString(KEY_DARK_NAV_BG, bgHex);
            }
        } else {
            isLight = sp.getBoolean(KEY_IS_LIGHT, "light".equals(mode));
            String def = isLight ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG;
            bgHex = sp.getString(KEY_BG, def);
            navBgHex = sp.getString(KEY_NAV_BG, bgHex);
        }
        int bgColor = parseColorSafe(bgHex, isLight ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG);
        int navColor = parseColorSafe(navBgHex, isLight ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG);
        applyNow(activity, webView, root, bgColor, navColor, isLight);
    }

    @SuppressWarnings("deprecation")
    private static void applyNow(Activity activity, WebView webView, View root, int bgColor, int navColor, boolean isLight) {
        Window window = activity.getWindow();
        if (root != null) {
            root.setBackgroundColor(bgColor);
        }
        if (webView != null) {
            webView.setBackgroundColor(bgColor);
        }
        if (window != null) {
            View decor = window.getDecorView();
            if (decor != null) {
                decor.setBackgroundColor(bgColor);
            }
            window.setStatusBarColor(bgColor);
            window.setNavigationBarColor(navColor);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setNavigationBarContrastEnforced(false);
            }
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
            if (controller != null) {
                controller.setAppearanceLightStatusBars(isLight);
                controller.setAppearanceLightNavigationBars(isLight);
            }
        }
    }

    @PluginMethod
    public void setSystemBars(PluginCall call) {
        final boolean isLight = Boolean.TRUE.equals(call.getBoolean("isLight", false));
        final String fallback = isLight ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG;
        final String bgHex = call.getString("backgroundColor", fallback);
        final String navBgHex = call.getString("navBackgroundColor", bgHex);
        final String mode = call.getString("mode", isLight ? "light" : "dark");
        final String lightBg = call.getString("lightBg", DEFAULT_LIGHT_BG);
        final String lightNavBg = call.getString("lightNavBg", lightBg);
        final String darkBg = call.getString("darkBg", DEFAULT_DARK_BG);
        final String darkNavBg = call.getString("darkNavBg", darkBg);

        final int bgColor = parseColorSafe(bgHex, fallback);
        final int navColor = parseColorSafe(navBgHex, fallback);

        Activity activity = getActivity();
        if (activity == null) {
            call.resolve();
            return;
        }

        SharedPreferences.Editor ed = activity.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE).edit();
        ed.putString(KEY_MODE, ("light".equals(mode) || "dark".equals(mode) || "system".equals(mode)) ? mode : (isLight ? "light" : "dark"));
        ed.putString(KEY_BG, bgHex);
        ed.putString(KEY_NAV_BG, navBgHex);
        ed.putBoolean(KEY_IS_LIGHT, isLight);
        ed.putString(KEY_LIGHT_BG, lightBg);
        ed.putString(KEY_LIGHT_NAV_BG, lightNavBg);
        ed.putString(KEY_DARK_BG, darkBg);
        ed.putString(KEY_DARK_NAV_BG, darkNavBg);
        ed.apply();

        activity.runOnUiThread(() -> {
            View root = activity.findViewById(android.R.id.content);
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            applyNow(activity, wv, root, bgColor, navColor, isLight);
            call.resolve();
        });
    }
}
