package studio.tymp.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.pm.PackageInfoCompat;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android Foreground Service (`dataSync`) executing resumable background update downloads
 * and incremental patching (`apk-delta`, `apk-full`, `web-delta`, `web-full`).
 *
 * Guarantees:
 * - Survives modal dismissal, app switching, and screen lock via `startForeground` + timed wake lock.
 * - Exposes live progress & Cancel action in Android system notification shade.
 * - Automatically falls back from delta (`apk-delta`/`web-delta`) to full package on any mismatch.
 * - Respects Android 10+ Background Activity Launch (BAL) rules by posting a tap-to-install
 *   notification when completing in the background.
 */
public class TympUpdateDownloadService extends Service {
    public static final String ACTION_START = "studio.tymp.mobile.action.START_UPDATE_DOWNLOAD";
    public static final String ACTION_CANCEL = "studio.tymp.mobile.action.CANCEL_UPDATE_DOWNLOAD";

    public static final String EXTRA_OPEN_UPDATE_MODAL = "tymp_open_update_modal";
    public static final String EXTRA_MODE = "mode";
    public static final String EXTRA_VERSION = "version";
    public static final String EXTRA_URL = "url";
    public static final String EXTRA_EXPECTED_SHA256 = "expectedSha256";
    public static final String EXTRA_TARGET_SHA256 = "targetSha256";
    public static final String EXTRA_FALLBACK_URL = "fallbackUrl";
    public static final String EXTRA_FALLBACK_SHA256 = "fallbackSha256";
    public static final String EXTRA_FULL_SIZE = "fullSize";
    public static final String EXTRA_PATCH_SIZE = "patchSize";
    public static final String EXTRA_MIN_NATIVE_CODE = "minNativeVersionCode";
    public static final String EXTRA_AUTO_LAUNCH = "autoLaunchOnReady";

    private static final String CHANNEL_ID = "tymp_app_updates";
    private static final int NOTIF_PROGRESS_ID = 41001;
    private static final int NOTIF_DONE_ID = 41002;
    private static final int MAX_APK_BYTES = 150 * 1024 * 1024;
    private static final int MIN_APK_BYTES = 64 * 1024;
    private static final int MAX_DELTA_BYTES = 120 * 1024 * 1024;
    private static final int MAX_REDIRECTS = 6;
    private static final int CONNECT_TIMEOUT_MS = 12_000;
    private static final int READ_TIMEOUT_MS = 25_000;
    private static final long WAKE_LOCK_TIMEOUT_MS = 15L * 60L * 1000L;

    public interface StateListener {
        void onStateChanged(DownloadSnapshot snapshot);
    }

    public static final class DownloadSnapshot {
        public final boolean active;
        public final String mode;          // apk-delta | apk-full | web-delta | web-full
        public final String phase;         // idle | connecting | downloading | patching | verifying | need_permission | ready | error | cancelled
        public final long downloaded;
        public final long total;
        public final int percent;
        public final String version;
        public final String fileName;
        public final String sha256;
        public final boolean sha256Verified;
        public final long bytes;
        public final long bytesSaved;
        public final String readyKind;     // apk | web-ota | ""
        public final String stagedWebPath; // non-empty when readyKind == "web-ota"
        public final long stagedNativeCode;
        public final boolean usedFallbackFull;
        public final String fallbackNote;
        public final boolean autoLaunchOnReady;
        public final String error;

        public DownloadSnapshot(
            boolean active,
            String mode,
            String phase,
            long downloaded,
            long total,
            int percent,
            String version,
            String fileName,
            String sha256,
            boolean sha256Verified,
            long bytes,
            long bytesSaved,
            String readyKind,
            String stagedWebPath,
            long stagedNativeCode,
            boolean usedFallbackFull,
            String fallbackNote,
            boolean autoLaunchOnReady,
            String error
        ) {
            this.active = active;
            this.mode = mode != null ? mode : "";
            this.phase = phase != null ? phase : "idle";
            this.downloaded = downloaded;
            this.total = total;
            this.percent = percent;
            this.version = version != null ? version : "";
            this.fileName = fileName != null ? fileName : "";
            this.sha256 = sha256 != null ? sha256 : "";
            this.sha256Verified = sha256Verified;
            this.bytes = bytes;
            this.bytesSaved = bytesSaved;
            this.readyKind = readyKind != null ? readyKind : "";
            this.stagedWebPath = stagedWebPath != null ? stagedWebPath : "";
            this.stagedNativeCode = stagedNativeCode;
            this.usedFallbackFull = usedFallbackFull;
            this.fallbackNote = fallbackNote != null ? fallbackNote : "";
            this.autoLaunchOnReady = autoLaunchOnReady;
            this.error = error != null ? error : "";
        }

        public static DownloadSnapshot idle() {
            return new DownloadSnapshot(false, "", "idle", 0, -1, 0, "", "", "", false, 0, 0, "", "", 0, false, "", false, "");
        }
    }

    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor();
    private static final AtomicBoolean IN_FLIGHT = new AtomicBoolean(false);
    private static final AtomicBoolean CANCEL_REQUESTED = new AtomicBoolean(false);
    private static final CopyOnWriteArrayList<StateListener> LISTENERS = new CopyOnWriteArrayList<>();
    private static volatile HttpURLConnection ACTIVE_CONN = null;
    private static volatile DownloadSnapshot CURRENT_STATE = DownloadSnapshot.idle();

    private long lastNotifUpdateMs = 0L;

    public static DownloadSnapshot getCurrentSnapshot() {
        return CURRENT_STATE;
    }

    public static boolean isInFlight() {
        return IN_FLIGHT.get();
    }

    public static void addListener(StateListener l) {
        if (l != null) LISTENERS.addIfAbsent(l);
    }

    public static void removeListener(StateListener l) {
        if (l != null) LISTENERS.remove(l);
    }

    public static void clearStagedReadyState() {
        if (!IN_FLIGHT.get()) {
            CURRENT_STATE = DownloadSnapshot.idle();
            notifyListeners(CURRENT_STATE);
        }
    }

    public static boolean requestCancel(Context ctx) {
        CANCEL_REQUESTED.set(true);
        final HttpURLConnection c = ACTIVE_CONN;
        if (c != null) {
            new Thread(() -> {
                try {
                    c.disconnect();
                } catch (Exception ignored) {}
            }).start();
        }
        if (ctx != null && IN_FLIGHT.get()) {
            try {
                Intent cancelIntent = new Intent(ctx, TympUpdateDownloadService.class);
                cancelIntent.setAction(ACTION_CANCEL);
                ctx.startService(cancelIntent);
            } catch (Exception ignored) {}
        }
        return true;
    }

    public static void startDownloadService(Context ctx, Intent startIntent) {
        startIntent.setAction(ACTION_START);
        ContextCompat.startForegroundService(ctx.getApplicationContext(), startIntent);
    }

    private static void publishState(DownloadSnapshot snap) {
        CURRENT_STATE = snap;
        notifyListeners(snap);
    }

    private static void notifyListeners(DownloadSnapshot snap) {
        for (StateListener l : LISTENERS) {
            try {
                l.onStateChanged(snap);
            } catch (Exception ignored) {}
        }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        ensureNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String action = intent.getAction();
        if (ACTION_CANCEL.equals(action)) {
            CANCEL_REQUESTED.set(true);
            final HttpURLConnection c = ACTIVE_CONN;
            if (c != null) {
                new Thread(() -> {
                    try {
                        c.disconnect();
                    } catch (Exception ignored) {}
                }).start();
            }
            if (!IN_FLIGHT.get()) {
                stopForegroundCompat();
                stopSelf();
            }
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(action)) {
            return START_NOT_STICKY;
        }

        final String mode = safeStr(intent.getStringExtra(EXTRA_MODE), "apk-full");
        final String version = safeStr(intent.getStringExtra(EXTRA_VERSION), "latest");
        final String url = safeStr(intent.getStringExtra(EXTRA_URL), "");
        final String expectedSha = TympAppUpdaterPlugin.normalizeHexSha256(intent.getStringExtra(EXTRA_EXPECTED_SHA256));
        final String targetSha = TympAppUpdaterPlugin.normalizeHexSha256(intent.getStringExtra(EXTRA_TARGET_SHA256));
        final String fallbackUrl = safeStr(intent.getStringExtra(EXTRA_FALLBACK_URL), "");
        final String fallbackSha = TympAppUpdaterPlugin.normalizeHexSha256(intent.getStringExtra(EXTRA_FALLBACK_SHA256));
        final long fullSize = intent.getLongExtra(EXTRA_FULL_SIZE, 0L);
        final long patchSize = intent.getLongExtra(EXTRA_PATCH_SIZE, 0L);
        final long minNativeCode = intent.getLongExtra(EXTRA_MIN_NATIVE_CODE, 0L);
        final boolean autoLaunch = intent.getBooleanExtra(EXTRA_AUTO_LAUNCH, false);

        if (!TympAppUpdaterPlugin.isAllowedDownloadUrl(url)) {
            publishState(new DownloadSnapshot(
                false, mode, "error", 0, -1, 0, version, "", "", false, 0, 0, "", "", 0, false, "", autoLaunch,
                "ERR_UNTRUSTED_URL: 下载链接不在可信更新源白名单内"
            ));
            stopSelf();
            return START_NOT_STICKY;
        }

        if (!IN_FLIGHT.compareAndSet(false, true)) {
            return START_NOT_STICKY;
        }
        CANCEL_REQUESTED.set(false);
        promoteToForeground("正在连接更新服务器…", version, 0, true);

        final long initialSaved = (mode.endsWith("-delta") && fullSize > 0 && patchSize > 0 && fullSize > patchSize)
            ? (fullSize - patchSize) : 0L;

        publishState(new DownloadSnapshot(
            true, mode, "connecting", 0, patchSize > 0 ? patchSize : fullSize, 0,
            version, "", "", false, 0, initialSaved, "", "", 0, false, "", autoLaunch, ""
        ));

        WORKER.execute(() -> runJob(
            mode, version, url, expectedSha, targetSha,
            fallbackUrl, fallbackSha, fullSize, patchSize, minNativeCode, autoLaunch
        ));

        return START_NOT_STICKY;
    }

    private void runJob(
        String requestedMode,
        String version,
        String url,
        String expectedSha,
        String targetSha,
        String fallbackUrl,
        String fallbackSha,
        long fullSize,
        long patchSize,
        long minNativeCode,
        boolean autoLaunch
    ) {
        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TympStudio:UpdateDownload");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
            }
        } catch (Exception ignored) {
            wakeLock = null;
        }

        try {
            if ("apk-delta".equals(requestedMode)) {
                try {
                    runApkDeltaPipeline(version, url, expectedSha, targetSha, fullSize, patchSize, autoLaunch);
                    return;
                } catch (Exception deltaEx) {
                    String msg = deltaEx.getMessage() != null ? deltaEx.getMessage() : "delta failed";
                    if (CANCEL_REQUESTED.get() || msg.contains("ERR_CANCELLED")) {
                        throw deltaEx;
                    }
                    if (!fallbackUrl.isEmpty() && TympAppUpdaterPlugin.isAllowedDownloadUrl(fallbackUrl)) {
                        String note = "增量补丁未命中基线或校验失败，已自动回退全量 APK 下载";
                        publishState(new DownloadSnapshot(
                            true, "apk-full", "connecting", 0, fullSize > 0 ? fullSize : -1, 0,
                            version, "", "", false, 0, 0, "", "", 0, true, note, autoLaunch, ""
                        ));
                        updateProgressNotification("已切换全量下载 v" + version + "…", 0, true);
                        runApkFullPipeline(version, fallbackUrl, !fallbackSha.isEmpty() ? fallbackSha : targetSha, true, note, autoLaunch);
                        return;
                    }
                    throw deltaEx;
                }
            } else if ("apk-full".equals(requestedMode)) {
                runApkFullPipeline(version, url, expectedSha, false, "", autoLaunch);
            } else if ("web-delta".equals(requestedMode)) {
                try {
                    runWebDeltaPipeline(version, url, expectedSha, fullSize, patchSize, minNativeCode, autoLaunch);
                    return;
                } catch (Exception deltaEx) {
                    String msg = deltaEx.getMessage() != null ? deltaEx.getMessage() : "web delta failed";
                    if (CANCEL_REQUESTED.get() || msg.contains("ERR_CANCELLED")) {
                        throw deltaEx;
                    }
                    if (!fallbackUrl.isEmpty() && TympAppUpdaterPlugin.isAllowedDownloadUrl(fallbackUrl) && !fallbackSha.isEmpty()) {
                        String note = "前端差量基线不匹配，已自动回退完整热更新包";
                        publishState(new DownloadSnapshot(
                            true, "web-full", "connecting", 0, fullSize > 0 ? fullSize : -1, 0,
                            version, "", "", false, 0, 0, "", "", 0, true, note, autoLaunch, ""
                        ));
                        updateProgressNotification("已切换完整热更新 v" + version + "…", 0, true);
                        runWebFullPipeline(version, fallbackUrl, fallbackSha, minNativeCode, true, note, autoLaunch);
                        return;
                    }
                    throw deltaEx;
                }
            } else if ("web-full".equals(requestedMode)) {
                runWebFullPipeline(version, url, expectedSha, minNativeCode, false, "", autoLaunch);
            } else {
                throw new IOException("unsupported update mode: " + requestedMode);
            }
        } catch (Exception ex) {
            String msg = ex.getMessage() != null ? ex.getMessage() : "download failed";
            boolean cancelled = CANCEL_REQUESTED.get() || msg.contains("ERR_CANCELLED");
            publishState(new DownloadSnapshot(
                false, requestedMode, cancelled ? "cancelled" : "error",
                0, -1, 0, version, "", "", false, 0, 0, "", "", 0, false, "", autoLaunch,
                cancelled ? "" : msg
            ));
            if (!cancelled) {
                postCompletionNotification("Tymp Studio 更新下载失败", "点击查看详情或改用其他更新源", false);
            }
        } finally {
            ACTIVE_CONN = null;
            IN_FLIGHT.set(false);
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {}
            }
            stopForegroundCompat();
            stopSelf();
        }
    }

    private void runApkDeltaPipeline(
        String version,
        String patchUrl,
        String patchExpectedSha,
        String targetExpectedSha,
        long fullSize,
        long patchSizeHint,
        boolean autoLaunch
    ) throws Exception {
        File updatesDir = ensureUpdatesDir();
        String safeVer = TympAppUpdaterPlugin.sanitizeFileToken(version);
        String patchFileName = "tymp-studio-" + safeVer + ".apkdelta";
        String finalApkName = "tymp-studio-" + safeVer + ".apk";
        File patchFile = new File(updatesDir, patchFileName);
        File targetApk = new File(updatesDir, finalApkName);
        File tmpPatchedApk = new File(updatesDir, finalApkName + ".patched.tmp");

        long savedEstimate = (fullSize > 0 && patchSizeHint > 0 && fullSize > patchSizeHint) ? (fullSize - patchSizeHint) : 0L;

        // 1. Resumable download of tiny .apkdelta patch
        DownloadBytesResult dl = downloadFileResumable(
            patchUrl,
            updatesDir,
            patchFileName,
            patchExpectedSha,
            MAX_DELTA_BYTES,
            128,
            false,
            "application/octet-stream, */*",
            (downloaded, total, pct) -> {
                int scaledPct = pct >= 0 ? Math.min(75, (pct * 75) / 100) : -1;
                publishState(new DownloadSnapshot(
                    true, "apk-delta", "downloading", downloaded, total, scaledPct,
                    version, patchFileName, "", false, 0, savedEstimate, "", "", 0, false, "", autoLaunch, ""
                ));
                String text = total > 0
                    ? String.format(Locale.ROOT, "增量下载 v%s · %s / %s (%d%%)", version, fmtBytes(downloaded), fmtBytes(total), Math.max(0, pct))
                    : String.format(Locale.ROOT, "增量下载 v%s · %s", version, fmtBytes(downloaded));
                updateProgressNotification(text, Math.max(0, scaledPct), scaledPct < 0);
            }
        );

        long actualSaved = fullSize > dl.bytes ? (fullSize - dl.bytes) : savedEstimate;
        publishState(new DownloadSnapshot(
            true, "apk-delta", "patching", dl.bytes, dl.bytes, 78,
            version, finalApkName, "", false, 0, actualSaved, "", "", 0, false, "", autoLaunch, ""
        ));
        updateProgressNotification("正在应用增量补丁合成 v" + version + "…", 78, false);

        // 2. Patch installed base APK -> reconstructed target APK
        File installedBaseApk = new File(getApplicationInfo().sourceDir);
        try {
            TympDeltaPatcher.PatchResult patched = TympDeltaPatcher.applyPatch(
                installedBaseApk,
                patchFile,
                tmpPatchedApk,
                targetExpectedSha,
                CANCEL_REQUESTED,
                (written, total, pct) -> {
                    int scaledPct = 78 + (pct * 20) / 100;
                    publishState(new DownloadSnapshot(
                        true, "apk-delta", "patching", written, total, Math.min(98, scaledPct),
                        version, finalApkName, "", false, 0, actualSaved, "", "", 0, false, "", autoLaunch, ""
                    ));
                    updateProgressNotification(
                        String.format(Locale.ROOT, "正在合成安装包 v%s (%d%%)", version, pct),
                        Math.min(98, scaledPct),
                        false
                    );
                }
            );

            if (targetApk.exists() && !targetApk.delete()) {
                throw new IOException("cannot replace previous cached APK");
            }
            if (!tmpPatchedApk.renameTo(targetApk)) {
                throw new IOException("cannot finalize patched APK");
            }
            //noinspection ResultOfMethodCallIgnored
            patchFile.delete();
            cleanupOldUpdatesExcept(updatesDir, finalApkName, "");

            boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || getPackageManager().canRequestPackageInstalls();
            boolean verified = !targetExpectedSha.isEmpty() || !patchExpectedSha.isEmpty();
            long savedFinal = patched.targetBytes > dl.bytes ? (patched.targetBytes - dl.bytes) : actualSaved;

            publishState(new DownloadSnapshot(
                false, "apk-delta", canInstall ? "ready" : "need_permission",
                patched.targetBytes, patched.targetBytes, 100,
                version, finalApkName, patched.targetSha256, verified, patched.targetBytes, savedFinal,
                "apk", "", 0, false, "", autoLaunch, ""
            ));
            postCompletionNotification(
                "Tymp Studio v" + version + " 增量更新就绪",
                String.format(Locale.ROOT, "仅下载 %s（省流 %s），点击立即安装", fmtBytes(dl.bytes), fmtBytes(savedFinal)),
                true
            );
        } finally {
            if (tmpPatchedApk.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpPatchedApk.delete();
            }
            if (patchFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                patchFile.delete();
            }
        }
    }

    private void runApkFullPipeline(
        String version,
        String url,
        String expectedSha,
        boolean usedFallbackFull,
        String fallbackNote,
        boolean autoLaunch
    ) throws Exception {
        File updatesDir = ensureUpdatesDir();
        String safeVer = TympAppUpdaterPlugin.sanitizeFileToken(version);
        String finalApkName = "tymp-studio-" + safeVer + ".apk";

        DownloadBytesResult dl = downloadFileResumable(
            url,
            updatesDir,
            finalApkName,
            expectedSha,
            MAX_APK_BYTES,
            MIN_APK_BYTES,
            true,
            "application/vnd.android.package-archive, application/octet-stream, */*",
            (downloaded, total, pct) -> {
                publishState(new DownloadSnapshot(
                    true, "apk-full", "downloading", downloaded, total, pct,
                    version, finalApkName, "", false, 0, 0, "", "", 0, usedFallbackFull, fallbackNote, autoLaunch, ""
                ));
                String text = total > 0
                    ? String.format(Locale.ROOT, "后台下载 v%s · %s / %s (%d%%)", version, fmtBytes(downloaded), fmtBytes(total), Math.max(0, pct))
                    : String.format(Locale.ROOT, "后台下载 v%s · %s", version, fmtBytes(downloaded));
                updateProgressNotification(text, Math.max(0, pct), pct < 0);
            }
        );

        boolean canInstall = Build.VERSION.SDK_INT < Build.VERSION_CODES.O
            || getPackageManager().canRequestPackageInstalls();
        publishState(new DownloadSnapshot(
            false, "apk-full", canInstall ? "ready" : "need_permission",
            dl.bytes, dl.bytes, 100,
            version, finalApkName, dl.sha256, !expectedSha.isEmpty(), dl.bytes, 0,
            "apk", "", 0, usedFallbackFull, fallbackNote, autoLaunch, ""
        ));
        postCompletionNotification(
            "Tymp Studio v" + version + " 下载完成",
            "SHA-256 校验已通过，点击立即安装更新",
            true
        );
    }

    private void runWebDeltaPipeline(
        String version,
        String url,
        String expectedSha,
        long fullSize,
        long patchSizeHint,
        long minNativeCode,
        boolean autoLaunch
    ) throws Exception {
        if (expectedSha.isEmpty()) {
            throw new IOException("ERR_OTA_SHA256_REQUIRED: Web delta requires expectedSha256");
        }
        long nativeCode = getCurrentNativeVersionCode();
        if (minNativeCode > 0 && nativeCode < minNativeCode) {
            throw new IOException("ERR_MIN_NATIVE_VERSION: requires APK versionCode >= " + minNativeCode);
        }

        File otaRoot = new File(getFilesDir(), "web_ota");
        if (!otaRoot.exists() && !otaRoot.mkdirs()) {
            throw new IOException("cannot create web_ota directory");
        }
        File updatesDir = ensureUpdatesDir();
        String safeVer = TympAppUpdaterPlugin.sanitizeFileToken(version);
        String deltaZipName = "web-ota-delta-" + safeVer + ".zip";
        long savedEst = (fullSize > 0 && patchSizeHint > 0 && fullSize > patchSizeHint) ? (fullSize - patchSizeHint) : 0L;

        DownloadBytesResult dl = downloadFileResumable(
            url,
            updatesDir,
            deltaZipName,
            expectedSha,
            (int) WebOtaManager.MAX_OTA_EXTRACT_BYTES,
            128,
            true,
            "application/zip, application/octet-stream, */*",
            (downloaded, total, pct) -> {
                int scaled = pct >= 0 ? Math.min(82, (pct * 82) / 100) : -1;
                publishState(new DownloadSnapshot(
                    true, "web-delta", "downloading", downloaded, total, scaled,
                    version, deltaZipName, "", false, 0, savedEst, "", "", 0, false, "", autoLaunch, ""
                ));
                updateProgressNotification("增量热更新下载 v" + version + "…", Math.max(0, scaled), scaled < 0);
            }
        );

        File deltaZip = new File(updatesDir, deltaZipName);
        File targetDir = new File(otaRoot, "v_" + safeVer + "_" + System.currentTimeMillis());
        try {
            publishState(new DownloadSnapshot(
                true, "web-delta", "patching", dl.bytes, dl.bytes, 90,
                version, deltaZipName, dl.sha256, true, dl.bytes, savedEst, "", "", 0, false, "", autoLaunch, ""
            ));
            updateProgressNotification("正在合并校验增量前端文件…", 90, false);

            WebOtaManager.applyWebDeltaZipSafe(this, deltaZip, targetDir);
            long actualSaved = fullSize > dl.bytes ? (fullSize - dl.bytes) : savedEst;

            publishState(new DownloadSnapshot(
                false, "web-delta", "ready", dl.bytes, dl.bytes, 100,
                version, deltaZipName, dl.sha256, true, dl.bytes, actualSaved,
                "web-ota", targetDir.getAbsolutePath(), nativeCode, false, "", autoLaunch, ""
            ));
            postCompletionNotification(
                "Tymp Studio 前端增量热更新 v" + version + " 已就绪",
                String.format(Locale.ROOT, "仅下载 %s，返回应用点击即可生效", fmtBytes(dl.bytes)),
                true
            );
        } finally {
            if (deltaZip.exists()) {
                //noinspection ResultOfMethodCallIgnored
                deltaZip.delete();
            }
        }
    }

    private void runWebFullPipeline(
        String version,
        String url,
        String expectedSha,
        long minNativeCode,
        boolean usedFallbackFull,
        String fallbackNote,
        boolean autoLaunch
    ) throws Exception {
        if (expectedSha.isEmpty()) {
            throw new IOException("ERR_OTA_SHA256_REQUIRED: Web OTA bundle requires expectedSha256");
        }
        long nativeCode = getCurrentNativeVersionCode();
        if (minNativeCode > 0 && nativeCode < minNativeCode) {
            throw new IOException("ERR_MIN_NATIVE_VERSION: requires APK versionCode >= " + minNativeCode);
        }

        File otaRoot = new File(getFilesDir(), "web_ota");
        if (!otaRoot.exists() && !otaRoot.mkdirs()) {
            throw new IOException("cannot create web_ota directory");
        }
        File updatesDir = ensureUpdatesDir();
        String safeVer = TympAppUpdaterPlugin.sanitizeFileToken(version);
        String zipName = "web-ota-" + safeVer + ".zip";

        DownloadBytesResult dl = downloadFileResumable(
            url,
            updatesDir,
            zipName,
            expectedSha,
            (int) WebOtaManager.MAX_OTA_EXTRACT_BYTES,
            128,
            true,
            "application/zip, application/octet-stream, */*",
            (downloaded, total, pct) -> {
                int scaled = pct >= 0 ? Math.min(88, (pct * 88) / 100) : -1;
                publishState(new DownloadSnapshot(
                    true, "web-full", "downloading", downloaded, total, scaled,
                    version, zipName, "", false, 0, 0, "", "", 0, usedFallbackFull, fallbackNote, autoLaunch, ""
                ));
                updateProgressNotification("后台下载热更新 v" + version + "…", Math.max(0, scaled), scaled < 0);
            }
        );

        File zipFile = new File(updatesDir, zipName);
        File targetDir = new File(otaRoot, "v_" + safeVer + "_" + System.currentTimeMillis());
        try {
            publishState(new DownloadSnapshot(
                true, "web-full", "verifying", dl.bytes, dl.bytes, 94,
                version, zipName, dl.sha256, true, dl.bytes, 0, "", "", 0, usedFallbackFull, fallbackNote, autoLaunch, ""
            ));
            WebOtaManager.extractWebOtaZipSafe(zipFile, targetDir);

            publishState(new DownloadSnapshot(
                false, "web-full", "ready", dl.bytes, dl.bytes, 100,
                version, zipName, dl.sha256, true, dl.bytes, 0,
                "web-ota", targetDir.getAbsolutePath(), nativeCode, usedFallbackFull, fallbackNote, autoLaunch, ""
            ));
            postCompletionNotification(
                "Tymp Studio 前端热更新 v" + version + " 已就绪",
                "已校验完成，返回应用点击即可生效",
                true
            );
        } finally {
            if (zipFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                zipFile.delete();
            }
        }
    }

    private interface DownloadProgressCb {
        void onProgress(long downloaded, long total, int percent);
    }

    private static final class DownloadBytesResult {
        final long bytes;
        final String sha256;

        DownloadBytesResult(long bytes, String sha256) {
            this.bytes = bytes;
            this.sha256 = sha256;
        }
    }

    private DownloadBytesResult downloadFileResumable(
        String urlStr,
        File updatesDir,
        String finalFileName,
        String expectedSha256,
        int maxBytes,
        int minBytes,
        boolean requireZipMagic,
        String acceptHeader,
        DownloadProgressCb cb
    ) throws Exception {
        HttpURLConnection conn = null;
        File partFile = new File(updatesDir, finalFileName + ".part");
        File metaFile = new File(updatesDir, finalFileName + ".part.meta");
        try {
            cleanupOldUpdatesExcept(updatesDir, partFile.getName(), metaFile.getName());
            String savedValidator = "";
            long existingBytes = 0L;
            if (partFile.isFile() && partFile.length() > 0 && partFile.length() < maxBytes) {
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

            conn = openFollowedRequest(urlStr, acceptHeader, existingBytes, savedValidator);
            ACTIVE_CONN = conn;
            int status = conn.getResponseCode();
            if (status == 416 && existingBytes > 0) {
                conn.disconnect();
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
                //noinspection ResultOfMethodCallIgnored
                metaFile.delete();
                existingBytes = 0L;
                conn = openFollowedRequest(urlStr, acceptHeader, 0L, "");
                ACTIVE_CONN = conn;
                status = conn.getResponseCode();
            }
            validateBinaryResponse(conn, status);

            boolean resumed = (status == HttpURLConnection.HTTP_PARTIAL && existingBytes > 0
                && TympAppUpdaterPlugin.isMatchingContentRange(conn.getHeaderField("Content-Range"), existingBytes));
            if (status == HttpURLConnection.HTTP_PARTIAL && !resumed) {
                conn.disconnect();
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
                //noinspection ResultOfMethodCallIgnored
                metaFile.delete();
                existingBytes = 0L;
                conn = openFollowedRequest(urlStr, acceptHeader, 0L, "");
                ACTIVE_CONN = conn;
                status = conn.getResponseCode();
                validateBinaryResponse(conn, status);
            }

            String validator = conn.getHeaderField("ETag");
            if (validator == null || validator.trim().isEmpty()) {
                validator = conn.getHeaderField("Last-Modified");
            }
            writePartMeta(metaFile, urlStr, expectedSha256, validator != null ? validator.trim() : "");

            long respLen = conn.getContentLengthLong();
            long contentLength = respLen > 0 ? (resumed ? existingBytes + respLen : respLen) : -1L;
            if (contentLength > maxBytes) {
                throw new IOException("ERR_TOO_LARGE: update package exceeds safety limit");
            }

            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] headerMagic = new byte[8];
            int magicCollected = 0;
            long downloaded = 0L;
            long lastEmitMs = 0L;

            if (resumed) {
                try (InputStream prevIn = new BufferedInputStream(new FileInputStream(partFile))) {
                    byte[] pbuf = new byte[16 * 1024];
                    int pn;
                    while ((pn = prevIn.read(pbuf)) >= 0) {
                        if (pn == 0) continue;
                        if (magicCollected < headerMagic.length) {
                            int take = Math.min(headerMagic.length - magicCollected, pn);
                            System.arraycopy(pbuf, 0, headerMagic, magicCollected, take);
                            magicCollected += take;
                        }
                        digest.update(pbuf, 0, pn);
                        downloaded += pn;
                    }
                }
                if (requireZipMagic && (magicCollected < 4 || !isZipMagic(headerMagic))) {
                    resumed = false;
                    downloaded = 0L;
                    magicCollected = 0;
                    digest.reset();
                    conn.disconnect();
                    //noinspection ResultOfMethodCallIgnored
                    partFile.delete();
                    //noinspection ResultOfMethodCallIgnored
                    metaFile.delete();
                    conn = openFollowedRequest(urlStr, acceptHeader, 0L, "");
                    ACTIVE_CONN = conn;
                    int retryStatus = conn.getResponseCode();
                    validateBinaryResponse(conn, retryStatus);
                    respLen = conn.getContentLengthLong();
                    contentLength = respLen > 0 ? respLen : -1L;
                    if (contentLength > maxBytes) {
                        throw new IOException("ERR_TOO_LARGE: update package exceeds safety limit");
                    }
                }
            }

            try (InputStream rawIn = new BufferedInputStream(conn.getInputStream());
                 FileOutputStream fos = new FileOutputStream(partFile, resumed)) {
                byte[] buf = new byte[16 * 1024];
                int n;
                while ((n = rawIn.read(buf)) >= 0) {
                    if (CANCEL_REQUESTED.get()) {
                        throw new IOException("ERR_CANCELLED: download cancelled by user");
                    }
                    if (n == 0) continue;
                    if (magicCollected < headerMagic.length) {
                        int take = Math.min(headerMagic.length - magicCollected, n);
                        System.arraycopy(buf, 0, headerMagic, magicCollected, take);
                        magicCollected += take;
                        if (magicCollected >= 4 && requireZipMagic && !isZipMagic(headerMagic)) {
                            throw new IOException("ERR_NOT_APK: downloaded content is not a valid archive");
                        }
                        if (magicCollected >= 8 && !requireZipMagic && !isDeltaMagic(headerMagic)) {
                            throw new IOException("ERR_DELTA_CORRUPT: downloaded patch does not start with TYMPDLT1");
                        }
                    }
                    downloaded += n;
                    if (downloaded > maxBytes) {
                        throw new IOException("ERR_TOO_LARGE: update package exceeds safety limit");
                    }
                    fos.write(buf, 0, n);
                    digest.update(buf, 0, n);

                    long now = System.currentTimeMillis();
                    if (now - lastEmitMs >= 150) {
                        lastEmitMs = now;
                        int pct = contentLength > 0 ? (int) Math.min(99, (downloaded * 100L) / contentLength) : -1;
                        cb.onProgress(downloaded, contentLength, pct);
                    }
                }
                fos.flush();
            }

            if (downloaded < minBytes) {
                throw new IOException("ERR_NOT_APK: downloaded file is unexpectedly truncated");
            }
            if (requireZipMagic && (magicCollected < 4 || !isZipMagic(headerMagic))) {
                throw new IOException("ERR_NOT_APK: downloaded content is not a valid archive");
            }
            if (!requireZipMagic && (magicCollected < 8 || !isDeltaMagic(headerMagic))) {
                throw new IOException("ERR_DELTA_CORRUPT: downloaded patch header invalid");
            }

            String actualSha = TympDeltaPatcher.toHex(digest.digest());
            if (!expectedSha256.isEmpty() && !expectedSha256.equalsIgnoreCase(actualSha)) {
                throw new IOException("ERR_SHA256_MISMATCH: expected " + expectedSha256 + " got " + actualSha);
            }

            File targetFile = new File(updatesDir, finalFileName);
            if (targetFile.exists() && !targetFile.delete()) {
                throw new IOException("cannot replace existing cached update file");
            }
            if (!partFile.renameTo(targetFile)) {
                throw new IOException("cannot finalize downloaded update file");
            }
            //noinspection ResultOfMethodCallIgnored
            metaFile.delete();
            partFile = null;
            return new DownloadBytesResult(downloaded, actualSha);
        } catch (Exception ex) {
            String errMsg = ex.getMessage() != null ? ex.getMessage() : "";
            boolean corrupt = errMsg.contains("ERR_SHA256_MISMATCH")
                || errMsg.contains("ERR_NOT_APK")
                || errMsg.contains("ERR_DELTA_CORRUPT")
                || errMsg.contains("ERR_HTML_RESPONSE")
                || errMsg.contains("ERR_TOO_LARGE");
            if (corrupt && partFile != null && partFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                partFile.delete();
                //noinspection ResultOfMethodCallIgnored
                metaFile.delete();
            }
            throw ex;
        } finally {
            ACTIVE_CONN = null;
            if (conn != null) conn.disconnect();
        }
    }

    private HttpURLConnection openFollowedRequest(String startUrl, String acceptHeader, long rangeStartByte, String ifRangeValidator) throws IOException {
        String current = startUrl;
        boolean startedHttps = TympAppUpdaterPlugin.isHttpsUrlPublic(startUrl);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (!TympAppUpdaterPlugin.isAllowedDownloadUrl(current)) {
                throw new IOException("ERR_UNTRUSTED_REDIRECT: blocked redirect to untrusted host");
            }
            URL url = new URL(current);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            ACTIVE_CONN = conn;
            if (CANCEL_REQUESTED.get()) {
                conn.disconnect();
                throw new IOException("ERR_CANCELLED: download cancelled by user");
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
                current = new URL(url, loc).toString();
                if (startedHttps && !TympAppUpdaterPlugin.isHttpsUrlPublic(current)) {
                    throw new IOException("ERR_INSECURE_REDIRECT: refused HTTPS->HTTP downgrade");
                }
                if (TympAppUpdaterPlugin.isHttpsUrlPublic(current)) {
                    startedHttps = true;
                }
                continue;
            }
            return conn;
        }
        throw new IOException("too many redirects");
    }

    private void validateBinaryResponse(HttpURLConnection conn, int status) throws IOException {
        if (CANCEL_REQUESTED.get()) {
            throw new IOException("ERR_CANCELLED: download cancelled by user");
        }
        if (status < 200 || status >= 300) {
            throw new IOException("ERR_HTTP_" + status + ": server returned HTTP " + status);
        }
        String ct = conn.getContentType() != null ? conn.getContentType().toLowerCase(Locale.ROOT) : "";
        if (ct.contains("text/html") || ct.contains("application/xhtml")) {
            throw new IOException("ERR_HTML_RESPONSE: download URL returned HTML page instead of binary package");
        }
    }

    private File ensureUpdatesDir() throws IOException {
        File updatesDir = new File(getCacheDir(), "updates");
        if (!updatesDir.exists() && !updatesDir.mkdirs()) {
            throw new IOException("cannot create updates cache directory");
        }
        return updatesDir;
    }

    private long getCurrentNativeVersionCode() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return PackageInfoCompat.getLongVersionCode(pi);
        } catch (Exception ignored) {
            return 0L;
        }
    }

    private String buildUserAgent() {
        try {
            PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
            return "TympStudio-Android/" + (pi.versionName != null ? pi.versionName : "1.0.0");
        } catch (Exception ignored) {
            return "TympStudio-Android";
        }
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && nm.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID,
                    "应用更新下载",
                    NotificationManager.IMPORTANCE_LOW
                );
                ch.setDescription("Tymp Studio 后台下载与增量更新进度通知");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private Notification buildProgressNotification(String text, String version, int percent, boolean indeterminate) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        openIntent.putExtra(EXTRA_OPEN_UPDATE_MODAL, true);
        PendingIntent contentPi = PendingIntent.getActivity(
            this, 1001, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Intent cancelIntent = new Intent(this, TympUpdateDownloadService.class);
        cancelIntent.setAction(ACTION_CANCEL);
        PendingIntent cancelPi = PendingIntent.getService(
            this, 1002, cancelIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("Tymp Studio 更新 v" + version)
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setProgress(100, Math.max(0, Math.min(100, percent)), indeterminate)
            .setContentIntent(contentPi)
            .addAction(0, "取消", cancelPi);
        return b.build();
    }

    private void promoteToForeground(String text, String version, int percent, boolean indeterminate) {
        Notification n = buildProgressNotification(text, version, percent, indeterminate);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIF_PROGRESS_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIF_PROGRESS_ID, n);
            }
        } catch (Exception ignored) {
            // Best effort if OEM restricts foreground promotion; download still runs
        }
    }

    private void updateProgressNotification(String text, int percent, boolean indeterminate) {
        long now = System.currentTimeMillis();
        if (now - lastNotifUpdateMs < 450 && percent < 100) return;
        lastNotifUpdateMs = now;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(NOTIF_PROGRESS_ID, buildProgressNotification(text, CURRENT_STATE.version, percent, indeterminate));
            }
        } catch (Exception ignored) {}
    }

    private void postCompletionNotification(String title, String text, boolean success) {
        try {
            Intent openIntent = new Intent(this, MainActivity.class);
            openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            openIntent.putExtra(EXTRA_OPEN_UPDATE_MODAL, true);
            PendingIntent pi = PendingIntent.getActivity(
                this, 1003, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
            Notification n = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(success ? android.R.drawable.stat_sys_download_done : android.R.drawable.stat_notify_error)
                .setContentTitle(title)
                .setContentText(text)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(pi)
                .build();
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.notify(NOTIF_DONE_ID, n);
            }
        } catch (Exception ignored) {}
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                //noinspection deprecation
                stopForeground(true);
            }
        } catch (Exception ignored) {}
    }

    private static String safeStr(String s, String def) {
        return (s != null && !s.trim().isEmpty()) ? s.trim() : def;
    }

    private static boolean isZipMagic(byte[] b) {
        return b != null && b.length >= 4
            && b[0] == 0x50 && b[1] == 0x4B && b[2] == 0x03 && b[3] == 0x04;
    }

    private static boolean isDeltaMagic(byte[] b) {
        return b != null && b.length >= 8
            && b[0] == 'T' && b[1] == 'Y' && b[2] == 'M' && b[3] == 'P'
            && b[4] == 'D' && b[5] == 'L' && b[6] == 'T' && b[7] == '1';
    }

    private static String[] readPartMeta(File metaFile) {
        if (metaFile == null || !metaFile.isFile()) return null;
        try (InputStream in = new BufferedInputStream(new FileInputStream(metaFile))) {
            byte[] buf = new byte[4096];
            int n = in.read(buf);
            if (n <= 0) return null;
            String txt = new String(buf, 0, n, StandardCharsets.UTF_8);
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

    private static void cleanupOldUpdatesExcept(File updatesDir, String keepA, String keepB) {
        File[] files = updatesDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isFile() && !f.getName().equals(keepA) && !f.getName().equals(keepB)) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    private static String fmtBytes(long bytes) {
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return String.format(Locale.ROOT, "%.1f KB", bytes / 1024.0);
        return String.format(Locale.ROOT, "%.2f MB", bytes / (1024.0 * 1024.0));
    }
}
