package studio.tymp.mobile;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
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
import java.io.FileInputStream;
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

    private static final String PREFS_APK_HASH = "TympInstalledApkHash";
    private static volatile TympAppUpdaterPlugin ACTIVE_INSTANCE = null;
    private static volatile boolean PENDING_OPEN_UPDATE_MODAL = false;

    private final ExecutorService metaExecutor = Executors.newFixedThreadPool(2);
    private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean downloadInFlight = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private volatile HttpURLConnection activeDownloadConn = null;
    private volatile String pendingApkName = null;

    private final TympUpdateDownloadService.StateListener bgListener = snapshot -> {
        if (snapshot.readyKind.equals("apk") && !snapshot.fileName.isEmpty()) {
            pendingApkName = snapshot.fileName;
        }
        emitProgress(snapshot.phase, snapshot.downloaded, snapshot.total, snapshot.percent);
        notifyListeners("downloadState", snapshotToJS(snapshot));
    };

    @Override
    public void load() {
        super.load();
        ACTIVE_INSTANCE = this;
        TympUpdateDownloadService.addListener(bgListener);
        if (PENDING_OPEN_UPDATE_MODAL) {
            PENDING_OPEN_UPDATE_MODAL = false;
            notifyListeners("openUpdateModal", new JSObject());
        }
    }

    @Override
    protected void handleOnDestroy() {
        TympUpdateDownloadService.removeListener(bgListener);
        if (ACTIVE_INSTANCE == this) {
            ACTIVE_INSTANCE = null;
        }
        super.handleOnDestroy();
    }

    public static void notifyOpenUpdateModalRequested() {
        TympAppUpdaterPlugin inst = ACTIVE_INSTANCE;
        if (inst != null) {
            inst.notifyListeners("openUpdateModal", new JSObject());
        } else {
            PENDING_OPEN_UPDATE_MODAL = true;
        }
    }

    private static JSObject snapshotToJS(TympUpdateDownloadService.DownloadSnapshot s) {
        JSObject obj = new JSObject();
        obj.put("active", s.active);
        obj.put("mode", s.mode);
        obj.put("phase", s.phase);
        obj.put("downloaded", s.downloaded);
        obj.put("total", s.total);
        obj.put("percent", s.percent);
        obj.put("version", s.version);
        obj.put("fileName", s.fileName);
        obj.put("sha256", s.sha256);
        obj.put("sha256Verified", s.sha256Verified);
        obj.put("bytes", s.bytes);
        obj.put("bytesSaved", s.bytesSaved);
        obj.put("readyKind", s.readyKind);
        obj.put("stagedWebPath", s.stagedWebPath);
        obj.put("usedFallbackFull", s.usedFallbackFull);
        obj.put("fallbackNote", s.fallbackNote);
        obj.put("autoLaunchOnReady", s.autoLaunchOnReady);
        obj.put("error", s.error);
        return obj;
    }

    private String getOrComputeInstalledApkSha256(Context ctx, PackageInfo pi, long versionCode) {
        try {
            if (pi.applicationInfo == null || pi.applicationInfo.sourceDir == null) return "";
            File baseApk = new File(pi.applicationInfo.sourceDir);
            if (!baseApk.isFile()) return "";
            String cacheKey = versionCode + ":" + pi.lastUpdateTime + ":" + baseApk.length();
            SharedPreferences sp = ctx.getSharedPreferences(PREFS_APK_HASH, Context.MODE_PRIVATE);
            String savedKey = sp.getString("key", "");
            String savedSha = sp.getString("sha256", "");
            if (cacheKey.equals(savedKey) && savedSha != null && savedSha.length() == 64) {
                return savedSha;
            }
            String sha = TympDeltaPatcher.sha256Hex(baseApk, null);
            sp.edit().putString("key", cacheKey).putString("sha256", sha).apply();
            return sha;
        } catch (Exception ignored) {
            return "";
        }
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        metaExecutor.execute(() -> {
            try {
                Context ctx = getContext();
                PackageManager pm = ctx.getPackageManager();
                PackageInfo pi = pm.getPackageInfo(ctx.getPackageName(), 0);
                long versionCode = PackageInfoCompat.getLongVersionCode(pi);
                boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                    || pm.canRequestPackageInstalls();
                String installedSha = getOrComputeInstalledApkSha256(ctx, pi, versionCode);
                long installedSize = 0L;
                if (pi.applicationInfo != null && pi.applicationInfo.sourceDir != null) {
                    File f = new File(pi.applicationInfo.sourceDir);
                    if (f.isFile()) installedSize = f.length();
                }
                boolean notifGranted = Build.VERSION.SDK_INT < 33
                    || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED;
                JSObject ret = new JSObject();
                ret.put("packageName", ctx.getPackageName());
                ret.put("versionName", pi.versionName != null ? pi.versionName : "0.0.0");
                ret.put("versionCode", versionCode);
                ret.put("canRequestPackageInstalls", canInstall);
                ret.put("sdkInt", Build.VERSION.SDK_INT);
                ret.put("installedApkSha256", installedSha);
                ret.put("installedApkSize", installedSize);
                ret.put("notificationsGranted", notifGranted);
                call.resolve(ret);
            } catch (Exception ex) {
                call.reject("failed to read package info: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void startBackgroundDownload(PluginCall call) {
        final String mode = call.getString("mode", "apk-full");
        final String version = call.getString("version", "latest");
        final String url = call.getString("url", "");
        final String expectedSha256 = normalizeHexSha256(call.getString("expectedSha256", ""));
        final String targetSha256 = normalizeHexSha256(call.getString("targetSha256", ""));
        final String fallbackUrl = call.getString("fallbackUrl", "");
        final String fallbackSha256 = normalizeHexSha256(call.getString("fallbackSha256", ""));
        final long fullSize = call.getInt("fullSize", 0);
        final long patchSize = call.getInt("patchSize", 0);
        final long minNativeVersionCode = call.getInt("minNativeVersionCode", 0);
        final boolean autoLaunchOnReady = call.getBoolean("autoLaunchOnReady", false);

        if (!isAllowedDownloadUrl(url)) {
            call.reject("ERR_UNTRUSTED_URL: 下载链接必须来自受信任的官方服务器、Gitee 或 GitHub");
            return;
        }
        if (TympUpdateDownloadService.isInFlight() || downloadInFlight.get()) {
            call.reject("ERR_BUSY: 已有更新下载任务正在进行中");
            return;
        }

        // Request POST_NOTIFICATIONS non-blockingly on Android 13+ so system progress bar is visible
        if (Build.VERSION.SDK_INT >= 33 && getActivity() != null) {
            if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                try {
                    ActivityCompat.requestPermissions(
                        getActivity(),
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        41010
                    );
                } catch (Exception ignored) {}
            }
        }

        Intent intent = new Intent(getContext(), TympUpdateDownloadService.class);
        intent.putExtra(TympUpdateDownloadService.EXTRA_MODE, mode);
        intent.putExtra(TympUpdateDownloadService.EXTRA_VERSION, version);
        intent.putExtra(TympUpdateDownloadService.EXTRA_URL, url);
        intent.putExtra(TympUpdateDownloadService.EXTRA_EXPECTED_SHA256, expectedSha256);
        intent.putExtra(TympUpdateDownloadService.EXTRA_TARGET_SHA256, targetSha256);
        intent.putExtra(TympUpdateDownloadService.EXTRA_FALLBACK_URL, fallbackUrl);
        intent.putExtra(TympUpdateDownloadService.EXTRA_FALLBACK_SHA256, fallbackSha256);
        intent.putExtra(TympUpdateDownloadService.EXTRA_FULL_SIZE, fullSize);
        intent.putExtra(TympUpdateDownloadService.EXTRA_PATCH_SIZE, patchSize);
        intent.putExtra(TympUpdateDownloadService.EXTRA_MIN_NATIVE_CODE, minNativeVersionCode);
        intent.putExtra(TympUpdateDownloadService.EXTRA_AUTO_LAUNCH, autoLaunchOnReady);
        TympUpdateDownloadService.startDownloadService(getContext(), intent);

        JSObject ret = new JSObject();
        ret.put("started", true);
        ret.put("state", snapshotToJS(TympUpdateDownloadService.getCurrentSnapshot()));
        call.resolve(ret);
    }

    @PluginMethod
    public void getDownloadStatus(PluginCall call) {
        TympUpdateDownloadService.DownloadSnapshot snap = TympUpdateDownloadService.getCurrentSnapshot();
        call.resolve(snapshotToJS(snap));
    }

    @PluginMethod
    public void applyReadyWebBundle(PluginCall call) {
        TympUpdateDownloadService.DownloadSnapshot snap = TympUpdateDownloadService.getCurrentSnapshot();
        if (!"web-ota".equals(snap.readyKind) || snap.stagedWebPath.isEmpty()) {
            call.reject("ERR_NO_WEB_OTA: 没有待应用的前端热更新包");
            return;
        }
        File targetDir = new File(snap.stagedWebPath);
        File indexHtml = new File(targetDir, "index.html");
        if (!indexHtml.isFile()) {
            call.reject("ERR_NO_WEB_OTA: 暂存的前端热更新文件已失效，请重新下载");
            return;
        }
        File otaRoot = new File(getContext().getFilesDir(), "web_ota");
        WebOtaManager.markPendingOta(getContext(), snap.version, targetDir, snap.stagedNativeCode);
        WebOtaManager.cleanupOldOtaDirs(otaRoot, targetDir);
        TympUpdateDownloadService.clearStagedReadyState();

        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("version", snap.version);
        ret.put("path", targetDir.getAbsolutePath());
        call.resolve(ret);

        if (getBridge() != null && getActivity() != null) {
            final String pathToApply = targetDir.getAbsolutePath();
            getActivity().runOnUiThread(() -> getBridge().setServerBasePath(pathToApply));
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
                partFile = new File(updatesDir, finalFileName + ".part");
                File metaFile = new File(updatesDir, finalFileName + ".part.meta");
                cleanupOldUpdatesExcept(updatesDir, partFile.getName(), metaFile.getName());

                // Read persisted .part.meta (url|expectedSha256|validator) to avoid splicing mismatched APK binaries
                String savedValidator = "";
                long existingBytes = 0L;
                if (partFile.isFile() && partFile.length() > 0 && partFile.length() < MAX_APK_BYTES) {
                    String[] metaParts = readPartMeta(metaFile);
                    boolean sameSource = metaParts != null
                        && urlStr.equals(metaParts[0])
                        && expectedSha256.equalsIgnoreCase(metaParts[1]);
                    if (sameSource) {
                        existingBytes = partFile.length();
                        savedValidator = metaParts[2];
                    } else {
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                        //noinspection ResultOfMethodCallIgnored
                        metaFile.delete();
                    }
                }

                emitProgress("connecting", existingBytes, -1, 0);
                conn = openFollowedRequest(urlStr, "application/vnd.android.package-archive, application/octet-stream, */*", true, existingBytes, savedValidator);
                activeDownloadConn = conn;
                if (cancelRequested.get()) {
                    throw new IOException("ERR_CANCELLED: download cancelled by user");
                }
                int status = conn.getResponseCode();
                if (status == 416 && existingBytes > 0) {
                    conn.disconnect();
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    //noinspection ResultOfMethodCallIgnored
                    metaFile.delete();
                    existingBytes = 0L;
                    conn = openFollowedRequest(urlStr, "application/vnd.android.package-archive, application/octet-stream, */*", true, 0L, "");
                    activeDownloadConn = conn;
                    status = conn.getResponseCode();
                }
                validateApkHttpResponse(conn, status);

                boolean resumed = (status == HttpURLConnection.HTTP_PARTIAL && existingBytes > 0
                    && isMatchingContentRange(conn.getHeaderField("Content-Range"), existingBytes));
                if (status == HttpURLConnection.HTTP_PARTIAL && !resumed) {
                    // Proxy returned misaligned Content-Range -> restart cleanly from byte 0
                    conn.disconnect();
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    //noinspection ResultOfMethodCallIgnored
                    metaFile.delete();
                    existingBytes = 0L;
                    conn = openFollowedRequest(urlStr, "application/vnd.android.package-archive, application/octet-stream, */*", true, 0L, "");
                    activeDownloadConn = conn;
                    status = conn.getResponseCode();
                    validateApkHttpResponse(conn, status);
                }

                // Persist validator (ETag or Last-Modified) for safe If-Range resume on future retries
                String validator = conn.getHeaderField("ETag");
                if (validator == null || validator.trim().isEmpty()) {
                    validator = conn.getHeaderField("Last-Modified");
                }
                writePartMeta(metaFile, urlStr, expectedSha256, validator != null ? validator.trim() : "");

                long respLen = conn.getContentLengthLong();
                long contentLength = respLen > 0 ? (resumed ? existingBytes + respLen : respLen) : -1L;
                if (contentLength > MAX_APK_BYTES) {
                    throw new IOException("ERR_TOO_LARGE: APK exceeds 150 MiB safety limit");
                }

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                byte[] headerMagic = new byte[4];
                int magicCollected = 0;
                long downloaded = 0;
                long lastEmitMs = 0;

                if (resumed) {
                    try (InputStream prevIn = new BufferedInputStream(new FileInputStream(partFile))) {
                        byte[] pbuf = new byte[16 * 1024];
                        int pn;
                        while ((pn = prevIn.read(pbuf)) >= 0) {
                            if (pn == 0) continue;
                            if (magicCollected < 4) {
                                int take = Math.min(4 - magicCollected, pn);
                                System.arraycopy(pbuf, 0, headerMagic, magicCollected, take);
                                magicCollected += take;
                            }
                            digest.update(pbuf, 0, pn);
                            downloaded += pn;
                        }
                    }
                    if (magicCollected < 4 || !isZipMagic(headerMagic)) {
                        resumed = false;
                        downloaded = 0;
                        magicCollected = 0;
                        digest.reset();
                        conn.disconnect();
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                        //noinspection ResultOfMethodCallIgnored
                        metaFile.delete();
                        conn = openFollowedRequest(urlStr, "application/vnd.android.package-archive, application/octet-stream, */*", true, 0L, "");
                        activeDownloadConn = conn;
                        int retryStatus = conn.getResponseCode();
                        validateApkHttpResponse(conn, retryStatus);
                        respLen = conn.getContentLengthLong();
                        contentLength = respLen > 0 ? respLen : -1L;
                        if (contentLength > MAX_APK_BYTES) {
                            throw new IOException("ERR_TOO_LARGE: APK exceeds 150 MiB safety limit");
                        }
                    }
                }

                try (InputStream rawIn = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream fos = new FileOutputStream(partFile, resumed)) {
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
                //noinspection ResultOfMethodCallIgnored
                metaFile.delete();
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
                // Keep .part file on network/cancel interruption for Range resume; delete on corruption/SHA/size errors
                String errMsg = ex.getMessage() != null ? ex.getMessage() : "download failed";
                boolean corrupt = errMsg.contains("ERR_SHA256_MISMATCH")
                    || errMsg.contains("ERR_NOT_APK")
                    || errMsg.contains("ERR_HTML_RESPONSE")
                    || errMsg.contains("ERR_TOO_LARGE");
                if (corrupt && partFile != null && partFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    File mf = new File(partFile.getPath() + ".meta");
                    //noinspection ResultOfMethodCallIgnored
                    mf.delete();
                }
                emitProgress("error", 0, -1, 0);
                call.reject(errMsg, ex);
            } finally {
                activeDownloadConn = null;
                if (conn != null) conn.disconnect();
                downloadInFlight.set(false);
            }
        });
    }

    @PluginMethod
    public void getActiveBundleInfo(PluginCall call) {
        WebOtaManager.BundleState st = WebOtaManager.getState(getContext());
        JSObject ret = new JSObject();
        ret.put("isOtaActive", st.isOtaActive);
        ret.put("activeVersion", st.activeVersion);
        ret.put("activePath", st.activePath);
        ret.put("confirmed", st.confirmed);
        ret.put("autoRolledBack", st.autoRolledBack);
        call.resolve(ret);
    }

    @PluginMethod
    public void confirmBundleHealthy(PluginCall call) {
        WebOtaManager.confirmHealthy(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void rollbackWebBundle(PluginCall call) {
        WebOtaManager.clearActiveOtaPreferences(getContext(), false);
        File otaRoot = new File(getContext().getFilesDir(), "web_ota");
        WebOtaManager.deleteRecursive(otaRoot);
        if (getBridge() != null && getActivity() != null) {
            getActivity().runOnUiThread(() -> {
                try {
                    getBridge().setServerAssetPath("public");
                } catch (Exception ignored) {
                    if (getBridge().getWebView() != null) {
                        getBridge().getWebView().reload();
                    }
                }
            });
        }
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void downloadAndApplyWebBundle(PluginCall call) {
        final String urlStr = call.getString("url", "");
        final String rawVersion = call.getString("version", "ota");
        final String expectedSha256 = normalizeHexSha256(call.getString("expectedSha256", ""));
        final long minNativeCode = call.getInt("minNativeVersionCode", 0);

        if (!isAllowedDownloadUrl(urlStr)) {
            call.reject("ERR_UNTRUSTED_URL: Web OTA URL must use official server, Gitee, or GitHub");
            return;
        }
        if (expectedSha256.isEmpty()) {
            call.reject("ERR_OTA_SHA256_REQUIRED: Web OTA bundle requires expectedSha256");
            return;
        }
        long currentNativeCode = 0;
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            currentNativeCode = PackageInfoCompat.getLongVersionCode(pi);
        } catch (Exception ignored) {}
        if (minNativeCode > 0 && currentNativeCode < minNativeCode) {
            call.reject("ERR_MIN_NATIVE_VERSION: requires APK versionCode >= " + minNativeCode + " (current " + currentNativeCode + ")");
            return;
        }
        if (!downloadInFlight.compareAndSet(false, true)) {
            call.reject("ERR_BUSY: another update download is already in progress");
            return;
        }
        cancelRequested.set(false);
        final long nativeCodeFinal = currentNativeCode;
        final String safeVer = sanitizeFileToken(rawVersion);

        downloadExecutor.execute(() -> {
            HttpURLConnection conn = null;
            File tmpZip = null;
            try {
                File otaRoot = new File(getContext().getFilesDir(), "web_ota");
                if (!otaRoot.exists() && !otaRoot.mkdirs()) {
                    throw new IOException("cannot create web_ota directory");
                }
                tmpZip = new File(getContext().getCacheDir(), "web-ota-" + safeVer + ".zip");
                emitProgress("connecting", 0, -1, 0);
                conn = openFollowedRequest(urlStr, "application/zip, application/octet-stream, */*", true, 0L);
                activeDownloadConn = conn;
                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IOException("ERR_HTTP_" + status + ": server returned HTTP " + status);
                }
                long total = conn.getContentLengthLong();
                if (total > WebOtaManager.MAX_OTA_EXTRACT_BYTES) {
                    throw new IOException("ERR_OTA_TOO_LARGE: zip exceeds 32 MiB");
                }
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                long downloaded = 0;
                long lastEmit = 0;
                try (InputStream in = new BufferedInputStream(conn.getInputStream());
                     FileOutputStream fos = new FileOutputStream(tmpZip)) {
                    byte[] buf = new byte[16 * 1024];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (cancelRequested.get()) throw new IOException("ERR_CANCELLED: download cancelled");
                        if (n == 0) continue;
                        downloaded += n;
                        if (downloaded > WebOtaManager.MAX_OTA_EXTRACT_BYTES) {
                            throw new IOException("ERR_OTA_TOO_LARGE: zip exceeds 32 MiB");
                        }
                        fos.write(buf, 0, n);
                        md.update(buf, 0, n);
                        long now = System.currentTimeMillis();
                        if (now - lastEmit >= 100) {
                            lastEmit = now;
                            int pct = total > 0 ? (int) Math.min(95, (downloaded * 95L) / total) : -1;
                            emitProgress("downloading", downloaded, total, pct);
                        }
                    }
                    fos.flush();
                }

                emitProgress("verifying", downloaded, downloaded, 96);
                String actualSha = toHex(md.digest());
                if (!expectedSha256.equalsIgnoreCase(actualSha)) {
                    throw new IOException("ERR_SHA256_MISMATCH: expected " + expectedSha256 + " got " + actualSha);
                }

                File targetDir = new File(otaRoot, "v_" + safeVer + "_" + System.currentTimeMillis());
                int fileCount = WebOtaManager.extractWebOtaZipSafe(tmpZip, targetDir);
                WebOtaManager.markPendingOta(getContext(), rawVersion, targetDir, nativeCodeFinal);
                WebOtaManager.cleanupOldOtaDirs(otaRoot, targetDir);

                emitProgress("ready", downloaded, downloaded, 100);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("version", rawVersion);
                ret.put("files", fileCount);
                ret.put("sha256", actualSha);
                ret.put("path", targetDir.getAbsolutePath());
                call.resolve(ret);

                if (getBridge() != null && getActivity() != null) {
                    final String pathToApply = targetDir.getAbsolutePath();
                    getActivity().runOnUiThread(() -> getBridge().setServerBasePath(pathToApply));
                }
            } catch (Exception ex) {
                emitProgress("error", 0, -1, 0);
                call.reject(ex.getMessage() != null ? ex.getMessage() : "web OTA failed", ex);
            } finally {
                if (tmpZip != null && tmpZip.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpZip.delete();
                }
                activeDownloadConn = null;
                if (conn != null) conn.disconnect();
                downloadInFlight.set(false);
            }
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelRequested.set(true);
        TympUpdateDownloadService.requestCancel(getContext());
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
        return openFollowedRequest(startUrl, acceptHeader, forApkDownload, 0L, "");
    }

    private HttpURLConnection openFollowedRequest(String startUrl, String acceptHeader, boolean forApkDownload, long rangeStartByte) throws IOException {
        return openFollowedRequest(startUrl, acceptHeader, forApkDownload, rangeStartByte, "");
    }

    private HttpURLConnection openFollowedRequest(String startUrl, String acceptHeader, boolean forApkDownload, long rangeStartByte, String ifRangeValidator) throws IOException {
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
            if (rangeStartByte > 0) {
                conn.setRequestProperty("Range", "bytes=" + rangeStartByte + "-");
                if (ifRangeValidator != null && !ifRangeValidator.isEmpty()) {
                    conn.setRequestProperty("If-Range", ifRangeValidator);
                }
            }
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

    private void validateApkHttpResponse(HttpURLConnection conn, int status) throws IOException {
        if (cancelRequested.get()) {
            throw new IOException("ERR_CANCELLED: download cancelled by user");
        }
        if (status < 200 || status >= 300) {
            throw new IOException("ERR_HTTP_" + status + ": server returned HTTP " + status);
        }
        String contentType = conn.getContentType() != null
            ? conn.getContentType().toLowerCase(Locale.ROOT)
            : "";
        if (contentType.contains("text/html") || contentType.contains("application/xhtml")) {
            throw new IOException("ERR_HTML_RESPONSE: download URL returned HTML page instead of APK (Gitee attachment may require browser download)");
        }
    }

    static boolean isMatchingContentRange(String header, long expectedStart) {
        if (header == null || expectedStart <= 0) return false;
        String h = header.trim().toLowerCase(Locale.ROOT);
        if (!h.startsWith("bytes ")) return false;
        String rest = h.substring(6).trim();
        int dash = rest.indexOf('-');
        if (dash <= 0) return false;
        try {
            long start = Long.parseLong(rest.substring(0, dash).trim());
            return start == expectedStart;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    private static String[] readPartMeta(File metaFile) {
        if (metaFile == null || !metaFile.isFile()) return null;
        try (InputStream in = new BufferedInputStream(new FileInputStream(metaFile))) {
            byte[] b = readBounded(in, 4096);
            String txt = new String(b, StandardCharsets.UTF_8);
            String[] lines = txt.split("\n", -1);
            if (lines.length >= 3) {
                return new String[]{lines[0].trim(), lines[1].trim(), lines[2].trim()};
            }
        } catch (Exception ignored) {}
        return null;
    }

    private static void writePartMeta(File metaFile, String url, String sha, String validator) {
        try (FileOutputStream fos = new FileOutputStream(metaFile)) {
            String body = (url != null ? url : "") + "\n" + (sha != null ? sha : "") + "\n" + (validator != null ? validator : "") + "\n";
            fos.write(body.getBytes(StandardCharsets.UTF_8));
        } catch (Exception ignored) {}
    }

    private static void cleanupOldUpdatesExcept(File updatesDir, String keepPartName, String keepMetaName) {
        File[] files = updatesDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isFile() && !f.getName().equals(keepPartName) && !f.getName().equals(keepMetaName)) {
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

    static boolean isHttpsUrlPublic(String urlStr) {
        return isHttpsUrl(urlStr);
    }

    static boolean isAllowedDownloadUrl(String urlStr) {
        // Official server (HTTPS or exact default IP release endpoint) plus Gitee/GitHub CDN redirects
        return isAllowedReleaseUrl(urlStr);
    }

    static String sanitizeFileToken(String raw) {
        if (raw == null || raw.isEmpty()) return "latest";
        String cleaned = raw.replaceAll("[^0-9A-Za-z._-]", "_");
        if (cleaned.length() > 40) cleaned = cleaned.substring(0, 40);
        return cleaned.isEmpty() ? "latest" : cleaned;
    }

    static String normalizeHexSha256(String raw) {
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
