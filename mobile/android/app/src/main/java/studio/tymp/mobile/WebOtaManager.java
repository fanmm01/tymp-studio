package studio.tymp.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Pure Android Web OTA bundle manager & 2-failure boot-loop watchdog.
 * Synchronously persists `CapWebViewSettings.serverBasePath` (Capacitor 7's native
 * persistence slot read by Bridge.loadWebView()) so OTA bundles survive cold restarts,
 * while guaranteeing automatic rollback to built-in `assets/public` after 2 unconfirmed launches
 * or native APK upgrades.
 */
public final class WebOtaManager {
    public static final String PREFS_OTA = "TympWebOtaPrefs";
    public static final String PREFS_CAP_WEBVIEW = "CapWebViewSettings";
    public static final String KEY_CAP_SERVER_PATH = "serverBasePath";

    private static final String KEY_ACTIVE_PATH = "active_bundle_path";
    private static final String KEY_ACTIVE_VERSION = "active_bundle_version";
    private static final String KEY_CONFIRMED = "bundle_confirmed";
    private static final String KEY_BOOT_ATTEMPTS = "unconfirmed_boot_count";
    private static final String KEY_NATIVE_VER_CODE = "ota_native_version_code";
    private static final String KEY_ROLLED_BACK = "last_auto_rolled_back";

    public static final int MAX_OTA_FILES = 512;
    public static final long MAX_OTA_EXTRACT_BYTES = 32L * 1024L * 1024L; // 32 MiB
    public static final int MAX_UNCONFIRMED_BOOTS = 2;

    private WebOtaManager() {}

    public static final class BundleState {
        public final boolean isOtaActive;
        public final String activeVersion;
        public final String activePath;
        public final boolean confirmed;
        public final boolean autoRolledBack;

        public BundleState(boolean isOtaActive, String activeVersion, String activePath, boolean confirmed, boolean autoRolledBack) {
            this.isOtaActive = isOtaActive;
            this.activeVersion = activeVersion;
            this.activePath = activePath;
            this.confirmed = confirmed;
            this.autoRolledBack = autoRolledBack;
        }
    }

    /**
     * Runs in MainActivity.onCreate() BEFORE super.onCreate() so Capacitor's Bridge
     * reads the rolled-back empty `serverBasePath` immediately on crash loop (>= 2 failures)
     * or after an APK versionCode upgrade. Uses synchronous commit() for crash durability.
     */
    public static boolean checkWatchdogBeforeBridgeInit(Context ctx, long currentNativeVersionCode) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_OTA, Context.MODE_PRIVATE);
        String activePath = prefs.getString(KEY_ACTIVE_PATH, "");
        if (activePath == null || activePath.isEmpty()) {
            return false;
        }
        File dir = new File(activePath);
        File indexHtml = new File(dir, "index.html");
        long otaNativeVer = prefs.getLong(KEY_NATIVE_VER_CODE, 0L);

        // 1. Auto-clear stale OTA if native APK was upgraded to a newer versionCode or files vanished
        if ((otaNativeVer > 0 && currentNativeVersionCode > otaNativeVer) || !indexHtml.isFile()) {
            clearActiveOtaPreferences(ctx, false);
            deleteRecursive(new File(ctx.getFilesDir(), "web_ota"));
            return true;
        }

        // 2. Crash-loop watchdog: rollback to built-in assets/public after 2 failed unconfirmed boots
        boolean confirmed = prefs.getBoolean(KEY_CONFIRMED, true);
        if (!confirmed) {
            int attempts = prefs.getInt(KEY_BOOT_ATTEMPTS, 0) + 1;
            if (attempts >= MAX_UNCONFIRMED_BOOTS) {
                clearActiveOtaPreferences(ctx, true);
                deleteRecursive(new File(ctx.getFilesDir(), "web_ota"));
                return true;
            }
            prefs.edit().putInt(KEY_BOOT_ATTEMPTS, attempts).commit();
        }
        return false;
    }

    /**
     * Persists both OTA metadata AND Capacitor 7's `CapWebViewSettings.serverBasePath` synchronously
     * via commit() so the applied Web OTA survives cold restarts and getState() reports isOtaActive=true.
     */
    public static void markPendingOta(Context ctx, String version, File bundleDir, long nativeVersionCode) {
        String absPath = bundleDir.getAbsolutePath();
        SharedPreferences capPrefs = ctx.getSharedPreferences(PREFS_CAP_WEBVIEW, Context.MODE_PRIVATE);
        capPrefs.edit().putString(KEY_CAP_SERVER_PATH, absPath).commit();

        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_OTA, Context.MODE_PRIVATE);
        prefs.edit()
            .putString(KEY_ACTIVE_PATH, absPath)
            .putString(KEY_ACTIVE_VERSION, version)
            .putBoolean(KEY_CONFIRMED, false)
            .putInt(KEY_BOOT_ATTEMPTS, 0)
            .putLong(KEY_NATIVE_VER_CODE, nativeVersionCode)
            .putBoolean(KEY_ROLLED_BACK, false)
            .commit();
    }

    public static void confirmHealthy(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_OTA, Context.MODE_PRIVATE);
        prefs.edit()
            .putBoolean(KEY_CONFIRMED, true)
            .putInt(KEY_BOOT_ATTEMPTS, 0)
            .commit();
    }

    public static void clearActiveOtaPreferences(Context ctx, boolean markAutoRolledBack) {
        SharedPreferences capPrefs = ctx.getSharedPreferences(PREFS_CAP_WEBVIEW, Context.MODE_PRIVATE);
        capPrefs.edit().remove(KEY_CAP_SERVER_PATH).commit();

        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_OTA, Context.MODE_PRIVATE);
        prefs.edit()
            .remove(KEY_ACTIVE_PATH)
            .remove(KEY_ACTIVE_VERSION)
            .putBoolean(KEY_CONFIRMED, true)
            .putInt(KEY_BOOT_ATTEMPTS, 0)
            .putBoolean(KEY_ROLLED_BACK, markAutoRolledBack)
            .commit();
    }

    public static BundleState getState(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS_OTA, Context.MODE_PRIVATE);
        SharedPreferences capPrefs = ctx.getSharedPreferences(PREFS_CAP_WEBVIEW, Context.MODE_PRIVATE);
        String capPath = capPrefs.getString(KEY_CAP_SERVER_PATH, "");
        String activePath = prefs.getString(KEY_ACTIVE_PATH, "");
        boolean active = capPath != null && !capPath.isEmpty() && activePath != null && !activePath.isEmpty() && new File(activePath, "index.html").isFile();
        return new BundleState(
            active,
            active ? prefs.getString(KEY_ACTIVE_VERSION, "") : "",
            active ? activePath : "",
            prefs.getBoolean(KEY_CONFIRMED, true),
            prefs.getBoolean(KEY_ROLLED_BACK, false)
        );
    }

    /**
     * Pure-Java safe OTA ZIP extractor with Zip-Slip containment, size/file bounds,
     * ort-wasm exclusion, automatic partial cleanup on error, and mandatory index.html root verification.
     */
    public static int extractWebOtaZipSafe(File zipFile, File targetDir) throws IOException {
        if (targetDir.exists()) {
            deleteRecursive(targetDir);
        }
        if (!targetDir.mkdirs()) {
            throw new IOException("cannot create web OTA target directory");
        }
        File canonRoot = targetDir.getCanonicalFile();
        String rootPrefix = canonRoot.getPath() + File.separator;

        int fileCount = 0;
        long totalBytes = 0;
        byte[] buf = new byte[16 * 1024];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)), StandardCharsets.UTF_8)) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                String rawName = entry.getName().replace('\\', '/');
                while (rawName.startsWith("/")) rawName = rawName.substring(1);
                if (rawName.isEmpty() || rawName.contains("..")) {
                    throw new IOException("ERR_ZIP_SLIP: illegal OTA zip entry " + entry.getName());
                }
                String low = rawName.toLowerCase(Locale.ROOT);
                if (low.startsWith("ort-wasm/") || low.contains("/ort-wasm/") || low.endsWith(".map")) {
                    zis.closeEntry();
                    continue;
                }
                File dst = new File(canonRoot, rawName).getCanonicalFile();
                if (!dst.getPath().startsWith(rootPrefix) && !dst.equals(canonRoot)) {
                    throw new IOException("ERR_ZIP_SLIP: canonical path escape " + entry.getName());
                }
                if (entry.isDirectory()) {
                    if (!dst.exists() && !dst.mkdirs()) {
                        throw new IOException("cannot create OTA subdir " + rawName);
                    }
                    zis.closeEntry();
                    continue;
                }
                fileCount++;
                if (fileCount > MAX_OTA_FILES) {
                    throw new IOException("ERR_OTA_TOO_MANY_FILES: exceeds " + MAX_OTA_FILES);
                }
                File parent = dst.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("cannot create parent dir for " + rawName);
                }
                try (FileOutputStream fos = new FileOutputStream(dst)) {
                    int n;
                    while ((n = zis.read(buf)) >= 0) {
                        if (n == 0) continue;
                        totalBytes += n;
                        if (totalBytes > MAX_OTA_EXTRACT_BYTES) {
                            throw new IOException("ERR_OTA_TOO_LARGE: extracted size exceeds 32 MiB");
                        }
                        fos.write(buf, 0, n);
                    }
                }
                zis.closeEntry();
            }
        } catch (IOException ex) {
            deleteRecursive(canonRoot);
            throw ex;
        }

        File indexHtml = new File(canonRoot, "index.html");
        if (!indexHtml.isFile() || indexHtml.length() < 64) {
            deleteRecursive(canonRoot);
            throw new IOException("ERR_OTA_INVALID_BUNDLE: missing index.html at web OTA root");
        }
        return fileCount;
    }

    public static String sha256File(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new BufferedInputStream(new FileInputStream(f))) {
            byte[] buf = new byte[16 * 1024];
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > 0) md.update(buf, 0, n);
            }
        }
        byte[] dig = md.digest();
        StringBuilder sb = new StringBuilder(dig.length * 2);
        for (byte b : dig) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    public static void cleanupOldOtaDirs(File otaRoot, File keepDir) {
        File[] children = otaRoot.listFiles();
        if (children == null) return;
        String keepPath = keepDir != null ? keepDir.getAbsolutePath() : "";
        for (File c : children) {
            if (!c.getAbsolutePath().equals(keepPath)) {
                deleteRecursive(c);
            }
        }
    }

    public static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursive(k);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
