package studio.tymp.mobile;

import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Android APK updater bridge for Tymp Studio.
 * - Reads real installed versionName / versionCode & install-permission state
 * - Performs CORS-free HTTPS JSON fetches for Gitee / GitHub Releases API
 * - Streams APK download to cacheDir/updates/ with live progress events,
 *   HTTPS-only redirect validation, HTML-login-wall detection, ZIP/APK magic-byte
 *   check, optional SHA-256 verification, and FileProvider installer handoff.
 */
@CapacitorPlugin(name = "TympAppUpdater")
public class TympAppUpdaterPlugin extends Plugin {
    private static final int MAX_JSON_BYTES = 1024 * 1024; // 1 MiB
    private static final int MAX_APK_BYTES = 150 * 1024 * 1024; // 150 MiB
    private static final int MIN_APK_BYTES = 64 * 1024; // 64 KiB sanity minimum
    private static final int MAX_REDIRECTS = 6;
    private static final int CONNECT_TIMEOUT_MS = 12_000;
    private static final int READ_TIMEOUT_MS = 25_000;

    private final ExecutorService metaExecutor = Executors.newFixedThreadPool(2);
    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloadInFlight = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private volatile HttpURLConnection activeDownloadConn = null;
    private volatile String pendingApkName = null;

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageManager pm = ctx.getPackageManager();
            PackageInfo pi = pm.getPackageInfo(ctx.getPackageName(), 0);
            long versionCode = PackageInfoCompat.getLongVersionCode(pi);
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || pm.canRequestPackageInstalls();
            JSObject ret = new JSObject();
            ret.put("packageName", ctx.getPackageName());
            ret.put("versionName", pi.versionName != null ? pi.versionName : "0.0.0");
            ret.put("versionCode", versionCode);
            ret.put("canRequestPackageInstalls", canInstall);
            ret.put("sdkInt", Build.VERSION.SDK_INT);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("failed to read package info: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void fetchText(PluginCall call) {
        final String urlStr = call.getString("url", "");
        if (!isAllowedReleaseUrl(urlStr)) {
            call.reject("URL is not an allowed release endpoint");
            return;
        }
        metaExecutor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                conn = openFollowedRequest(urlStr, "application/json, text/plain;q=0.9, */*;q=0.1", false);
                int code = conn.getResponseCode();
                InputStream is = code >= 200 && code < 400 ? conn.getInputStream() : conn.getErrorStream();
                byte[] body = readBounded(is, MAX_JSON_BYTES);
                JSObject ret = new JSObject();
                ret.put("status", code);
                ret.put("contentType", conn.getContentType() != null ? conn.getContentType() : "");
                ret.put("finalUrl", conn.getURL() != null ? conn.getURL().toString() : urlStr);
                ret.put("text", new String(body, StandardCharsets.UTF_8));
                call.resolve(ret);
            } catch (Exception ex) {
                call.reject("fetch failed: " + ex.getMessage(), ex);
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        final String urlStr = call.getString("url", "");
        final String rawVersion = call.getString("version", "latest");
        final String expectedSha256 = normalizeHexSha256(call.getString("expectedSha256", ""));

        if (!isAllowedDownloadUrl(urlStr)) {
            call.reject("ERR_UNTRUSTED_URL: APK download URL must use trusted official server, Gitee, or GitHub");
            return;
        }
        if (!downloadInFlight.compareAndSet(false, true)) {
            call.reject("ERR_BUSY: another APK download is already in progress");
            return;
        }
        cancelRequested.set(false);

        final String safeVer = sanitizeFileToken(rawVersion);
        final String finalFileName = "tymp-studio-" + safeVer + ".apk";

        downloadExecutor.execute(() -> {
            HttpURLConnection conn = null;
            File partFile = null;
            try {
                File updatesDir = new File(getContext().getCacheDir(), "updates");
                if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                    throw new IOException("cannot create updates cache directory");
                }
                cleanupOldUpdates(updatesDir);

                emitProgress("connecting", 0, -1, 0);
                conn = openFollowedRequest(urlStr, "application/vnd.android.package-archive, application/octet-stream, */*", true);
                activeDownloadConn = conn;
                if (cancelRequested.get()) {
                    throw new IOException("ERR_CANCELLED: download cancelled by user");
                }
                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IOException("ERR_HTTP_" + status + ": server returned HTTP " + status);
                }

                String contentType = conn.getContentType() != null
                    ? conn.getContentType().toLowerCase(Locale.ROOT)
                    : "";
                if (contentType.contains("text/html") || contentType.contains("application/xhtml")) {
                    throw new IOException("ERR_HTML_RESPONSE: download URL returned HTML page instead of APK (Gitee attachment may require browser download)");
                }

                long contentLength = conn.getContentLengthLong();
                if (contentLength > MAX_APK_BYTES) {
                    throw new IOException("ERR_TOO_LARGE: APK exceeds 150 MiB safety limit");
                }

                partFile = new File(updatesDir, finalFileName + ".part");
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] headerMagic = new byte[4];
                int magicCollected = 0;
                long downloaded = 0;
                long lastEmitMs = 0;

                try (InputStream rawIn = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream fos = new FileOutputStream(partFile)) {
                    byte[] buf = new byte[16 * 1024];
                    int n;
                    while ((n = rawIn.read(buf)) >= 0) {
                        if (cancelRequested.get()) {
                            throw new IOException("ERR_CANCELLED: download cancelled by user");
                        }
                        if (n == 0) continue;
                        if (magicCollected < 4) {
                            int take = Math.min(4 - magicCollected, n);
                            System.arraycopy(buf, 0, headerMagic, magicCollected, take);
                            magicCollected += take;
                            if (magicCollected == 4 && !isZipMagic(headerMagic)) {
                                throw new IOException("ERR_NOT_APK: downloaded content is not a valid APK archive (possible login/error page)");
                            }
                        }
                        downloaded += n;
                        if (downloaded > MAX_APK_BYTES) {
                            throw new IOException("ERR_TOO_LARGE: APK exceeds 150 MiB safety limit");
                        }
                        fos.write(buf, 0, n);
                        digest.update(buf, 0, n);

                        long now = System.currentTimeMillis();
                        if (now - lastEmitMs >= 120) {
                            lastEmitMs = now;
                            int pct = contentLength > 0
                                ? (int) Math.min(99, (downloaded * 100L) / contentLength)
                                : -1;
                            emitProgress("downloading", downloaded, contentLength, pct);
                        }
                    }
                    fos.flush();
                }

                if (downloaded < MIN_APK_BYTES || magicCollected < 4 || !isZipMagic(headerMagic)) {
                    throw new IOException("ERR_NOT_APK: downloaded file is incomplete or not a valid APK");
                }

                emitProgress("verifying", downloaded, contentLength > 0 ? contentLength : downloaded, 100);
                String actualSha256 = toHex(digest.digest());
                if (!expectedSha256.isEmpty() && !expectedSha256.equalsIgnoreCase(actualSha256)) {
                    throw new IOException("ERR_SHA256_MISMATCH: expected " + expectedSha256 + " got " + actualSha256);
                }

                File targetApk = new File(updatesDir, finalFileName);
                if (targetApk.exists() && !targetApk.delete()) {
                    throw new IOException("cannot replace existing cached APK");
                }
                if (!partFile.renameTo(targetApk)) {
                    throw new IOException("cannot finalize downloaded APK");
                }
                partFile = null;
                pendingApkName = finalFileName;

                boolean verifiedSha = !expectedSha256.isEmpty();
                boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || getContext().getPackageManager().canRequestPackageInstalls();

                JSObject ret = new JSObject();
                ret.put("bytes", downloaded);
                ret.put("sha256", actualSha256);
                ret.put("sha256Verified", verifiedSha);
                ret.put("fileName", finalFileName);

                if (!canInstall) {
                    emitProgress("need_permission", downloaded, downloaded, 100);
                    ret.put("status", "need_install_permission");
                    call.resolve(ret);
                    return;
                }

                launchApkInstaller(targetApk);
                emitProgress("ready", downloaded, downloaded, 100);
                ret.put("status", "installer_launched");
                call.resolve(ret);
            } catch (Exception ex) {
                if (partFile != null && partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                }
                emitProgress("error", 0, -1, 0);
                call.reject(ex.getMessage() != null ? ex.getMessage() : "download failed", ex);
            } finally {
                activeDownloadConn = null;
                if (conn != null) conn.disconnect();
                downloadInFlight.set(false);
            }
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelRequested.set(true);
        final HttpURLConnection c = activeDownloadConn;
        if (c != null) {
            metaExecutor.execute(() -> {
                try {
                    c.disconnect();
                } catch (Exception ignored) {
                    // best effort socket abort
                }
            });
        }
        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                intent.setData(Uri.parse("package:" + getContext().getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
            }
            JSObject ret = new JSObject();
            ret.put("opened", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("failed to open install permission settings: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void installDownloadedApk(PluginCall call) {
        try {
            String requestedName = call.getString("fileName", pendingApkName != null ? pendingApkName : "");
            String safeName = new File(requestedName).getName();
            if (safeName.isEmpty() || !safeName.endsWith(".apk")) {
                call.reject("ERR_NO_APK: no downloaded APK available");
                return;
            }
            File updatesDir = new File(getContext().getCacheDir(), "updates").getCanonicalFile();
            File apkFile = new File(updatesDir, safeName).getCanonicalFile();
            if (!apkFile.getPath().startsWith(updatesDir.getPath() + File.separator) || !apkFile.isFile()) {
                call.reject("ERR_NO_APK: cached APK not found");
                return;
            }
            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || getContext().getPackageManager().canRequestPackageInstalls();
            JSObject ret = new JSObject();
            if (!canInstall) {
                ret.put("status", "need_install_permission");
                call.resolve(ret);
                return;
            }
            launchApkInstaller(apkFile);
            ret.put("status", "installer_launched");
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("failed to launch installer: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        String urlStr = call.getString("url", "");
        if (!isHttpsUrl(urlStr) && !isAllowedDefaultServerHttpReleaseUrl(urlStr)) {
            call.reject("only https:// or official server release URLs can be opened externally");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(urlStr));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("opened", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("failed to open browser: " + ex.getMessage(), ex);
        }
    }

    private void launchApkInstaller(File apkFile) {
        Context ctx = getContext();
        Uri contentUri = FileProvider.getUriForFile(
            ctx,
            ctx.getPackageName() + ".fileprovider",
            apkFile
        );
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(contentUri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        ctx.startActivity(intent);
    }

    private void emitProgress(String phase, long downloaded, long total, int percent) {
        JSObject ev = new JSObject();
        ev.put("phase", phase);
        ev.put("downloaded", downloaded);
        ev.put("total", total);
        ev.put("percent", percent);
        notifyListeners("downloadProgress", ev);
    }

    private HttpURLConnection openFollowedRequest(String startUrl, String acceptHeader, boolean forApkDownload) throws IOException {
        String current = startUrl;
        boolean startedHttps = isHttpsUrl(startUrl);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            boolean allowed = forApkDownload ? isAllowedDownloadUrl(current) : isAllowedReleaseUrl(current);
            if (!allowed) {
                throw new IOException("ERR_UNTRUSTED_REDIRECT: blocked redirect to untrusted host");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            if (forApkDownload) {
                activeDownloadConn = conn;
                if (cancelRequested.get()) {
                    conn.disconnect();
                    throw new IOException("ERR_CANCELLED: download cancelled by user");
                }
            }
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", acceptHeader);
            conn.setRequestProperty("User-Agent", buildUserAgent());
            int code = conn.getResponseCode();
            if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                String loc = conn.getHeaderField("Location");
                conn.disconnect();
                if (loc == null || loc.isEmpty()) {
                    throw new IOException("redirect without Location header");
                }
                URL nextUrl = new URL(url, loc);
                current = nextUrl.toString();
                if (startedHttps && !isHttpsUrl(current)) {
                    throw new IOException("ERR_INSECURE_REDIRECT: refused HTTPS->HTTP downgrade");
                }
                if (isHttpsUrl(current)) {
                    startedHttps = true;
                }
                continue;
            }
            return conn;
        }
        throw new IOException("too many redirects");
    }

    private String buildUserAgent() {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            return "TympStudio-Android/" + (pi.versionName != null ? pi.versionName : "1.0.0");
        } catch (Exception ignored) {
            return "TympStudio-Android";
        }
    }

    private static byte[] readBounded(InputStream is, int maxBytes) throws IOException {
        if (is == null) return new byte[0];
        try (InputStream in = new BufferedInputStream(is)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = in.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) {
                    throw new IOException("response exceeds size limit");
                }
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    private static void cleanupOldUpdates(File updatesDir) {
        File[] files = updatesDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isFile()) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static boolean isZipMagic(byte[] b) {
        return b != null && b.length >= 4
            && b[0] == 0x50 && b[1] == 0x4B && b[2] == 0x03 && b[3] == 0x04;
    }

    private static boolean isHttpsUrl(String urlStr) {
        if (urlStr == null || urlStr.isEmpty()) return false;
        try {
            URI u = URI.create(urlStr.trim());
            return "https".equalsIgnoreCase(u.getScheme()) && u.getHost() != null && !u.getHost().isEmpty();
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isAllowedDefaultServerHttpReleaseUrl(String urlStr) {
        if (urlStr == null || urlStr.isEmpty()) return false;
        try {
            URI u = URI.create(urlStr.trim()).normalize();
            if (!"http".equalsIgnoreCase(u.getScheme())) return false;
            String host = u.getHost();
            int port = u.getPort();
            String path = u.getPath();
            return "154.8.155.71".equals(host)
                && port == 27865
                && path != null
                && path.startsWith("/api/v1/releases/");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isAllowedReleaseUrl(String urlStr) {
        if (isAllowedDefaultServerHttpReleaseUrl(urlStr)) return true;
        if (!isHttpsUrl(urlStr)) return false;
        String host = URI.create(urlStr.trim()).getHost().toLowerCase(Locale.ROOT);
        return host.equals("xingxu-fz.fun")
            || host.endsWith(".xingxu-fz.fun")
            || host.equals("gitee.com")
            || host.endsWith(".gitee.com")
            || host.endsWith(".giteeusercontent.com")
            || host.endsWith(".gitcdn.gitee.com")
            || host.equals("api.github.com")
            || host.equals("github.com")
            || host.endsWith(".github.com")
            || host.equals("objects.githubusercontent.com")
            || host.equals("release-assets.githubusercontent.com")
            || host.endsWith(".githubusercontent.com");
    }

    private static boolean isAllowedDownloadUrl(String urlStr) {
        // Official server (HTTPS or exact default IP release endpoint) plus Gitee/GitHub CDN redirects
        return isAllowedReleaseUrl(urlStr);
    }

    private static String sanitizeFileToken(String raw) {
        if (raw == null || raw.isEmpty()) return "latest";
        String cleaned = raw.replaceAll("[^0-9A-Za-z._-]", "_");
        if (cleaned.length() > 40) cleaned = cleaned.substring(0, 40);
        return cleaned.isEmpty() ? "latest" : cleaned;
    }

    private static String normalizeHexSha256(String raw) {
        if (raw == null) return "";
        String t = raw.trim().toLowerCase(Locale.ROOT);
        return t.matches("^[0-9a-f]{64}$") ? t : "";
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }
}
