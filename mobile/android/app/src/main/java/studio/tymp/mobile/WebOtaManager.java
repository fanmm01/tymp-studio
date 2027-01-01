package studio.tymp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.res.AssetManager;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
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

    /**
     * File provider abstraction so incremental Web OTA can reuse unchanged files either from
     * an active OTA directory, Android's built-in `assets/public`, or a test fixture directory.
     */
    public interface BaseFileOpener {
        InputStream open(String relPath) throws IOException;
    }

    /**
     * Applies an incremental `tymp-web-delta-v1` ZIP into a clean staging `targetDir`,
     * reusing unchanged files from the active OTA bundle or APK `assets/public`,
     * verifying EVERY resulting file's SHA-256 against `delta-manifest.json`, and
     * cleaning up atomically on any mismatch (so caller can seamlessly fall back to full OTA).
     */
    public static int applyWebDeltaZipSafe(Context ctx, File deltaZip, File targetDir) throws IOException {
        BundleState cur = getState(ctx);
        final File activeDir = (cur.isOtaActive && cur.activePath != null && !cur.activePath.isEmpty())
            ? new File(cur.activePath)
            : null;
        final AssetManager assets = ctx.getAssets();
        BaseFileOpener opener = relPath -> {
            if (activeDir != null) {
                File f = new File(activeDir, relPath);
                if (f.isFile()) {
                    return new BufferedInputStream(new FileInputStream(f));
                }
            }
            return new BufferedInputStream(assets.open("public/" + relPath));
        };
        return applyWebDeltaZipSafe(deltaZip, targetDir, opener);
    }

    /**
     * Pure-JVM testable incremental Web OTA applicator.
     */
    public static int applyWebDeltaZipSafe(File deltaZip, File targetDir, BaseFileOpener baseOpener) throws IOException {
        if (targetDir.exists()) {
            deleteRecursive(targetDir);
        }
        if (!targetDir.mkdirs()) {
            throw new IOException("cannot create web OTA delta target directory");
        }
        File canonRoot = targetDir.getCanonicalFile();
        String rootPrefix = canonRoot.getPath() + File.separator;

        long totalBytes = 0L;
        byte[] buf = new byte[16 * 1024];
        String manifestJson = null;
        Set<String> extractedPaths = new HashSet<>();
        Map<String, String> extractedHashes = new HashMap<>();

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(deltaZip)), StandardCharsets.UTF_8)) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                String rawName = normalizeSafeRelPath(entry.getName());
                if (rawName == null) {
                    throw new IOException("ERR_ZIP_SLIP: illegal web delta entry " + entry.getName());
                }
                if ("delta-manifest.json".equals(rawName)) {
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    int n;
                    int read = 0;
                    while ((n = zis.read(buf)) >= 0) {
                        read += n;
                        if (read > 1024 * 1024) {
                            throw new IOException("ERR_WEB_DELTA_CORRUPT: delta-manifest.json exceeds 1 MiB");
                        }
                        if (n > 0) bos.write(buf, 0, n);
                    }
                    manifestJson = new String(bos.toByteArray(), StandardCharsets.UTF_8);
                    zis.closeEntry();
                    continue;
                }
                if (isExcludedWebAsset(rawName)) {
                    zis.closeEntry();
                    continue;
                }
                File dst = new File(canonRoot, rawName).getCanonicalFile();
                if (!dst.getPath().startsWith(rootPrefix) && !dst.equals(canonRoot)) {
                    throw new IOException("ERR_ZIP_SLIP: canonical path escape " + entry.getName());
                }
                if (entry.isDirectory()) {
                    if (!dst.exists() && !dst.mkdirs()) {
                        throw new IOException("cannot create delta subdir " + rawName);
                    }
                    zis.closeEntry();
                    continue;
                }
                if (extractedPaths.size() >= MAX_OTA_FILES) {
                    throw new IOException("ERR_OTA_TOO_MANY_FILES: exceeds " + MAX_OTA_FILES);
                }
                File parent = dst.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("cannot create parent dir for " + rawName);
                }
                MessageDigest md = newSha256();
                try (FileOutputStream fos = new FileOutputStream(dst)) {
                    int n;
                    while ((n = zis.read(buf)) >= 0) {
                        if (n == 0) continue;
                        totalBytes += n;
                        if (totalBytes > MAX_OTA_EXTRACT_BYTES) {
                            throw new IOException("ERR_OTA_TOO_LARGE: extracted size exceeds 32 MiB");
                        }
                        fos.write(buf, 0, n);
                        md.update(buf, 0, n);
                    }
                }
                extractedPaths.add(rawName);
                extractedHashes.put(rawName, bytesToHex(md.digest()));
                zis.closeEntry();
            }

            if (manifestJson == null || manifestJson.trim().isEmpty()) {
                throw new IOException("ERR_WEB_DELTA_CORRUPT: missing delta-manifest.json");
            }
            JSONObject manifest = new JSONObject(manifestJson);
            if (!"tymp-web-delta-v1".equals(manifest.optString("format", ""))) {
                throw new IOException("ERR_WEB_DELTA_CORRUPT: unsupported web delta format");
            }
            JSONObject filesObj = manifest.optJSONObject("files");
            if (filesObj == null || filesObj.length() == 0) {
                throw new IOException("ERR_WEB_DELTA_CORRUPT: empty files map");
            }
            if (filesObj.length() > MAX_OTA_FILES) {
                throw new IOException("ERR_OTA_TOO_MANY_FILES: manifest exceeds " + MAX_OTA_FILES);
            }

            // Verify every file listed in manifest: either extracted from deltaZip or copied from base
            Set<String> expectedSet = new HashSet<>();
            Iterator<String> keys = filesObj.keys();
            while (keys.hasNext()) {
                String rawKey = keys.next();
                String rel = normalizeSafeRelPath(rawKey);
                if (rel == null || isExcludedWebAsset(rel)) {
                    throw new IOException("ERR_ZIP_SLIP: illegal manifest path " + rawKey);
                }
                String wantSha = filesObj.optString(rawKey, "").trim().toLowerCase(Locale.ROOT);
                if (wantSha.length() != 64) {
                    throw new IOException("ERR_WEB_DELTA_CORRUPT: invalid sha256 for " + rel);
                }
                expectedSet.add(rel);

                if (extractedPaths.contains(rel)) {
                    String gotSha = extractedHashes.get(rel);
                    if (!wantSha.equals(gotSha)) {
                        throw new IOException("ERR_SHA256_MISMATCH: delta file hash mismatch on " + rel);
                    }
                    continue;
                }

                // Unchanged file: copy from base bundle and verify SHA-256
                File dst = new File(canonRoot, rel).getCanonicalFile();
                if (!dst.getPath().startsWith(rootPrefix)) {
                    throw new IOException("ERR_ZIP_SLIP: base copy escape " + rel);
                }
                File parent = dst.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw new IOException("cannot create parent dir for " + rel);
                }
                MessageDigest md = newSha256();
                try (InputStream baseIn = baseOpener.open(rel);
                     FileOutputStream fos = new FileOutputStream(dst)) {
                    int n;
                    while ((n = baseIn.read(buf)) >= 0) {
                        if (n == 0) continue;
                        totalBytes += n;
                        if (totalBytes > MAX_OTA_EXTRACT_BYTES) {
                            throw new IOException("ERR_OTA_TOO_LARGE: combined web OTA exceeds 32 MiB");
                        }
                        fos.write(buf, 0, n);
                        md.update(buf, 0, n);
                    }
                } catch (IOException ex) {
                    throw new IOException("ERR_WEB_DELTA_BASE_MISMATCH: missing or unreadable base file " + rel, ex);
                }
                String gotSha = bytesToHex(md.digest());
                if (!wantSha.equals(gotSha)) {
                    throw new IOException("ERR_WEB_DELTA_BASE_MISMATCH: base file hash mismatch on " + rel);
                }
            }

            // Ensure no unexpected stray files were extracted outside manifest
            for (String p : extractedPaths) {
                if (!expectedSet.contains(p)) {
                    throw new IOException("ERR_WEB_DELTA_CORRUPT: unexpected file outside manifest " + p);
                }
            }

            File indexHtml = new File(canonRoot, "index.html");
            if (!indexHtml.isFile() || indexHtml.length() < 64) {
                throw new IOException("ERR_OTA_INVALID_BUNDLE: missing index.html after web delta apply");
            }
            return expectedSet.size();
        } catch (IOException ex) {
            deleteRecursive(canonRoot);
            throw ex;
        } catch (Exception ex) {
            deleteRecursive(canonRoot);
            throw new IOException("ERR_WEB_DELTA_CORRUPT: " + ex.getMessage(), ex);
        }
    }

    private static String normalizeSafeRelPath(String name) {
        if (name == null) return null;
        String rel = name.replace('\\', '/');
        while (rel.startsWith("/")) rel = rel.substring(1);
        if (rel.isEmpty() || rel.contains("..")) return null;
        return rel;
    }

    private static boolean isExcludedWebAsset(String rel) {
        String low = rel.toLowerCase(Locale.ROOT);
        return low.startsWith("ort-wasm/") || low.contains("/ort-wasm/") || low.endsWith(".map");
    }

    private static MessageDigest newSha256() throws IOException {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (Exception ex) {
            throw new IOException("SHA-256 unavailable", ex);
        }
    }

    private static String bytesToHex(byte[] dig) {
        StringBuilder sb = new StringBuilder(dig.length * 2);
        for (byte b : dig) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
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
