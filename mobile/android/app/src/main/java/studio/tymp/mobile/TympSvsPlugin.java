package studio.tymp.mobile;

import android.app.Activity;
import android.content.ComponentCallbacks2;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import studio.tymp.mobile.svs.SvsOnnxEngine;
import studio.tymp.mobile.svs.SvsPhonemizer;
import studio.tymp.mobile.svs.SvsVoicebankRegistry;

/**
 * Native client-side OpenVPI DiffSinger ONNX Singing Voice Synthesis plugin for Android.
 * Stores voicebanks and WAV LRU cache strictly inside app-private local storage (`filesDir/svs/`),
 * enabling zero-permission, zero-server, 100% offline installation and synthesis in every app mode.
 */
@CapacitorPlugin(name = "TympSvs")
public class TympSvsPlugin extends Plugin {
    private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService renderExecutor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean installInFlight = new AtomicBoolean(false);
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private final AtomicReference<HttpURLConnection> activeDownloadConn = new AtomicReference<>(null);
    private final Object progressLock = new Object();

    private File svsRootDir;
    private File vbDir;
    private File cacheDir;
    private SvsOnnxEngine engine;
    private SvsPhonemizer.HanziTable hanziTable;
    private SvsPhonemizer.HanziTable jyutpingTable;
    private JSObject lastProgress;
    private ComponentCallbacks2 memoryCallback;

    @Override
    public void load() {
        super.load();
        Context ctx = getContext();
        svsRootDir = new File(ctx.getFilesDir(), "svs");
        vbDir = new File(svsRootDir, "voicebanks");
        cacheDir = new File(svsRootDir, "cache");
        //noinspection ResultOfMethodCallIgnored
        vbDir.mkdirs();
        //noinspection ResultOfMethodCallIgnored
        cacheDir.mkdirs();

        try (InputStream is = ctx.getAssets().open("public/svs/hanzi_pinyin.bin")) {
            hanziTable = SvsPhonemizer.HanziTable.parse(is);
        } catch (Throwable ignored) {
            hanziTable = null;
        }
        try (InputStream is = ctx.getAssets().open("public/svs/hanzi_jyutping.bin")) {
            jyutpingTable = SvsPhonemizer.HanziTable.parse(is);
        } catch (Throwable ignored) {
            jyutpingTable = null;
        }
        engine = new SvsOnnxEngine(cacheDir, SvsOnnxEngine.DEFAULT_MAX_CACHE_BYTES, hanziTable, jyutpingTable);

        memoryCallback = new ComponentCallbacks2() {
            @Override
            public void onTrimMemory(int level) {
                if (level >= TRIM_MEMORY_RUNNING_LOW || level >= TRIM_MEMORY_UI_HIDDEN) {
                    if (engine != null) engine.unload();
                }
            }

            @Override
            public void onConfigurationChanged(Configuration newConfig) {}

            @Override
            public void onLowMemory() {
                if (engine != null) engine.unload();
            }
        };
        ctx.getApplicationContext().registerComponentCallbacks(memoryCallback);
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        try {
            if (memoryCallback != null && getContext() != null) {
                getContext().getApplicationContext().unregisterComponentCallbacks(memoryCallback);
            }
        } catch (Throwable ignored) {
        }
        cancelRequested.set(true);
        HttpURLConnection conn = activeDownloadConn.getAndSet(null);
        if (conn != null) {
            try { conn.disconnect(); } catch (Throwable ignored) {}
        }
        if (engine != null) engine.close();
        ioExecutor.shutdownNow();
        renderExecutor.shutdownNow();
    }

    private void updateProgress(String vbId, String state, int percent, long downloaded, long total, String message) {
        JSObject obj = new JSObject();
        obj.put("voicebankId", vbId);
        obj.put("state", state);
        obj.put("percent", percent);
        obj.put("downloadedBytes", downloaded);
        obj.put("totalBytes", total);
        obj.put("message", message != null ? message : "");
        synchronized (progressLock) {
            lastProgress = obj;
        }
        notifyListeners("svsInstallProgress", obj);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        try {
            boolean hasOrt = engine != null && engine.isOnnxRuntimeAvailable();
            List<SvsVoicebankRegistry.VoicebankInfo> list = SvsVoicebankRegistry.listVoicebanks(vbDir);
            JSArray vbArr = new JSArray();
            for (SvsVoicebankRegistry.VoicebankInfo vb : list) {
                vbArr.put(vb.toJson());
            }
            long[] cs = engine != null ? engine.cacheStats() : new long[]{0, 0, SvsOnnxEngine.DEFAULT_MAX_CACHE_BYTES};
            long freeBytes = SvsVoicebankRegistry.getFreeStorageBytes(svsRootDir);

            JSObject ret = new JSObject();
            ret.put("available", hasOrt);
            ret.put("deploymentScope", "android-native");
            ret.put("hasOnnxRuntime", hasOrt);
            ret.put("hasPyPinyin", hanziTable != null);
            JSArray provs = new JSArray();
            if (hasOrt) provs.put("CPUExecutionProvider (ARM64 NEON)");
            ret.put("providers", provs);
            ret.put("workerLoaded", engine != null && engine.isLoaded());
            ret.put("voicebanksDir", vbDir.getAbsolutePath());
            ret.put("voicebanks", vbArr);
            ret.put("cacheCount", cs[0]);
            ret.put("cacheBytes", cs[1]);
            ret.put("maxCacheBytes", cs[2]);
            if (freeBytes >= 0) ret.put("freeStorageBytes", freeBytes);
            synchronized (progressLock) {
                if (lastProgress != null) ret.put("installProgress", lastProgress);
            }
            ret.put("runtimeHint", hasOrt
                ? ""
                : "本机设备架构未匹配内置 ONNX Runtime，仅可使用零下载离线共振峰人声。");
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("读取端侧声库状态失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void installPreset(PluginCall call) {
        String presetId = call.getString("presetId", "").trim();
        SvsVoicebankRegistry.VoicebankInfo preset = SvsVoicebankRegistry.findPreset(presetId);
        if (preset == null) {
            call.reject("未知预置声库: " + presetId);
            return;
        }
        if (!installInFlight.compareAndSet(false, true)) {
            call.reject("已有声库正在下载或解压，请稍候完成或先取消");
            return;
        }
        cancelRequested.set(false);

        List<String> urls = new ArrayList<>();
        if (preset.downloadUrl != null && !preset.downloadUrl.isEmpty()) urls.add(preset.downloadUrl);
        if (preset.mirrorUrls != null) urls.addAll(preset.mirrorUrls);

        updateProgress(preset.id, "downloading", 0, 0, 0, "准备下载 " + preset.name + "…");
        JSObject started = new JSObject();
        started.put("ok", true);
        started.put("started", true);
        started.put("presetId", preset.id);
        call.resolve(started);

        ioExecutor.execute(() -> runDownloadAndInstall(preset, urls));
    }

    @PluginMethod
    public void installFromUrl(PluginCall call) {
        String rawUrl = call.getString("url", "").trim();
        String rawName = call.getString("name", "").trim();
        if (!SvsVoicebankRegistry.isAllowedDownloadUrl(rawUrl)) {
            call.reject("请输入合法的 HTTPS 声库 .zip 下载链接（或局域网 HTTP 链接）");
            return;
        }
        if (!installInFlight.compareAndSet(false, true)) {
            call.reject("已有声库正在下载或解压，请稍候完成或先取消");
            return;
        }
        cancelRequested.set(false);

        String guessName = rawName;
        if (guessName.isEmpty()) {
            String pathPart = rawUrl;
            int q = pathPart.indexOf('?');
            if (q >= 0) pathPart = pathPart.substring(0, q);
            int slash = pathPart.lastIndexOf('/');
            guessName = slash >= 0 ? pathPart.substring(slash + 1) : "voicebank";
            if (guessName.toLowerCase(Locale.ROOT).endsWith(".zip")) {
                guessName = guessName.substring(0, guessName.length() - 4);
            }
        }
        SvsVoicebankRegistry.VoicebankInfo custom = new SvsVoicebankRegistry.VoicebankInfo();
        custom.id = SvsVoicebankRegistry.sanitizeVoicebankId(guessName);
        custom.name = guessName.isEmpty() ? custom.id : guessName;
        custom.languages = Collections.singletonList("mandarin");
        custom.license = "用户通过链接部署的 OpenUtau DiffSinger 声库（请遵循原声库许可协议）";
        custom.attribution = "Vocals: " + custom.name + " (DiffSinger)";
        custom.preset = false;

        updateProgress(custom.id, "downloading", 0, 0, 0, "准备从链接下载 " + custom.name + "…");
        JSObject started = new JSObject();
        started.put("ok", true);
        started.put("started", true);
        started.put("voicebankId", custom.id);
        call.resolve(started);

        ioExecutor.execute(() -> runDownloadAndInstall(custom, Collections.singletonList(rawUrl)));
    }

    private void runDownloadAndInstall(SvsVoicebankRegistry.VoicebankInfo target, List<String> urls) {
        File tmpZip = new File(svsRootDir, ".dl_" + target.id + "_" + System.nanoTime() + ".zip");
        try {
            SvsVoicebankRegistry.downloadZipWithFallback(
                urls,
                tmpZip,
                (st, pct, dl, tot, msg) -> updateProgress(target.id, st, pct, dl, tot, msg),
                cancelRequested,
                activeDownloadConn
            );
            updateProgress(target.id, "extracting", 84, tmpZip.length(), tmpZip.length(), "正在安全校验并解压声库…");
            File dstDir = new File(vbDir, target.id);
            if (engine != null) engine.unload();
            SvsVoicebankRegistry.extractZipSafe(
                tmpZip,
                dstDir,
                (st, pct, dl, tot, msg) -> updateProgress(target.id, st, pct, dl, tot, msg),
                cancelRequested
            );
            if (!target.preset) {
                String parsed = SvsVoicebankRegistry.parseCharacterName(dstDir);
                if (!parsed.isEmpty()) {
                    target.name = parsed;
                    target.attribution = "Vocals: " + parsed + " (DiffSinger)";
                }
            }
            target.installedAt = SvsVoicebankRegistry.nowIsoUtc();
            SvsVoicebankRegistry.writeVoicebankMeta(dstDir, target);
            if (engine != null) engine.clearCache();
            SvsVoicebankRegistry.InspectResult ins = SvsVoicebankRegistry.inspectVoicebank(dstDir);
            String doneMsg = ins.ready
                ? (target.name + " 已就绪（可完全离线试唱）")
                : (target.name + " 已解压，但缺少模型：" + ins.missingReason);
            updateProgress(target.id, "done", 100, tmpZip.length(), tmpZip.length(), doneMsg);
        } catch (Exception ex) {
            boolean cancelled = cancelRequested.get() || (ex.getMessage() != null && ex.getMessage().contains("ERR_CANCELLED"));
            updateProgress(target.id, cancelled ? "idle" : "error", 0, 0, 0,
                cancelled ? "已取消下载" : (ex.getMessage() != null ? ex.getMessage() : "安装失败"));
        } finally {
            if (tmpZip.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tmpZip.delete();
            }
            installInFlight.set(false);
        }
    }

    @PluginMethod
    public void cancelInstall(PluginCall call) {
        cancelRequested.set(true);
        HttpURLConnection conn = activeDownloadConn.getAndSet(null);
        if (conn != null) {
            ioExecutor.execute(() -> {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            });
        }
        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void pickAndImportZip(PluginCall call) {
        if (!installInFlight.compareAndSet(false, true)) {
            call.reject("已有声库正在安装或解压，请稍候完成");
            return;
        }
        cancelRequested.set(false);
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("*/*");
            intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/zip", "application/x-zip-compressed", "application/octet-stream"});
            startActivityForResult(call, intent, "handlePickZipResult");
        } catch (Exception ex) {
            installInFlight.set(false);
            call.reject("无法打开手机文件选择器: " + ex.getMessage(), ex);
        }
    }

    @ActivityCallback
    private void handlePickZipResult(PluginCall call, ActivityResult result) {
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            installInFlight.set(false);
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        final Uri uri = result.getData().getData();
        final String displayName = queryDisplayName(uri);
        final String baseName = stripZipExt(displayName != null && !displayName.isEmpty() ? displayName : "voicebank.zip");
        final String vbId = SvsVoicebankRegistry.sanitizeVoicebankId(baseName);

        updateProgress(vbId, "extracting", 10, 0, 0, "正在读取本地声库 " + displayName + "…");

        ioExecutor.execute(() -> {
            File tmpZip = new File(svsRootDir, ".import_" + vbId + "_" + System.nanoTime() + ".zip");
            try {
                copyUriToTempZip(uri, tmpZip, vbId);
                updateProgress(vbId, "extracting", 55, tmpZip.length(), tmpZip.length(), "正在安全解压至本地声库目录…");
                File dstDir = new File(vbDir, vbId);
                if (engine != null) engine.unload();
                SvsVoicebankRegistry.extractZipSafe(
                    tmpZip,
                    dstDir,
                    (st, pct, dl, tot, msg) -> updateProgress(vbId, st, pct, dl, tot, msg),
                    cancelRequested
                );
                String disp = SvsVoicebankRegistry.parseCharacterName(dstDir);
                if (disp.isEmpty()) disp = baseName.isEmpty() ? vbId : baseName;

                SvsVoicebankRegistry.VoicebankInfo info = new SvsVoicebankRegistry.VoicebankInfo();
                info.id = vbId;
                info.name = disp;
                info.languages = Collections.singletonList("mandarin");
                info.license = "用户本地导入的 OpenUtau DiffSinger 声库（请遵循原声库许可协议）";
                info.attribution = "Vocals: " + disp + " (DiffSinger)";
                info.installedAt = SvsVoicebankRegistry.nowIsoUtc();
                SvsVoicebankRegistry.writeVoicebankMeta(dstDir, info);
                if (engine != null) engine.clearCache();

                SvsVoicebankRegistry.VoicebankInfo found = null;
                for (SvsVoicebankRegistry.VoicebankInfo item : SvsVoicebankRegistry.listVoicebanks(vbDir)) {
                    if (item.id.equals(vbId)) {
                        found = item;
                        break;
                    }
                }
                updateProgress(vbId, "done", 100, tmpZip.length(), tmpZip.length(), disp + " 导入完成");

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("cancelled", false);
                ret.put("voicebank", found != null ? found.toJson() : info.toJson());
                call.resolve(ret);
            } catch (Exception ex) {
                updateProgress(vbId, "error", 0, 0, 0, ex.getMessage() != null ? ex.getMessage() : "导入失败");
                call.reject("导入本地声库失败: " + ex.getMessage(), ex);
            } finally {
                if (tmpZip.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    tmpZip.delete();
                }
                installInFlight.set(false);
            }
        });
    }

    private void copyUriToTempZip(Uri uri, File dst, String vbId) throws IOException {
        try (InputStream is = getContext().getContentResolver().openInputStream(uri)) {
            if (is == null) throw new IOException("无法打开所选文件");
            try (InputStream bis = new BufferedInputStream(is, 65536);
                 FileOutputStream fos = new FileOutputStream(dst)) {
                byte[] buf = new byte[65536];
                byte[] hdr = new byte[4];
                int hdrGot = 0;
                long total = 0;
                long lastReport = 0;
                int n;
                while ((n = bis.read(buf)) >= 0) {
                    if (cancelRequested.get()) throw new IOException("ERR_CANCELLED: 已取消导入");
                    if (n == 0) continue;
                    if (hdrGot < 4) {
                        int take = Math.min(4 - hdrGot, n);
                        System.arraycopy(buf, 0, hdr, hdrGot, take);
                        hdrGot += take;
                        if (hdrGot == 4) {
                            boolean isZip = hdr[0] == 'P' && hdr[1] == 'K'
                                && (hdr[2] == 3 || hdr[2] == 5) && (hdr[3] == 4 || hdr[3] == 6);
                            if (!isZip) {
                                throw new IOException("所选文件不是有效的 .zip 压缩包");
                            }
                        }
                    }
                    total += n;
                    if (total > SvsVoicebankRegistry.MAX_ZIP_EXTRACT_BYTES) {
                        throw new IOException("压缩包超过 1.6 GiB 安全上限");
                    }
                    fos.write(buf, 0, n);
                    long now = System.currentTimeMillis();
                    if (now - lastReport >= 250) {
                        lastReport = now;
                        updateProgress(vbId, "extracting", 30, total, 0,
                            String.format(Locale.US, "正在读入本地压缩包 %.1f MB…", total / (1024.0 * 1024.0)));
                    }
                }
                if (total < 22) throw new IOException("所选文件为空或损坏");
            }
        }
    }

    private String queryDisplayName(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                return c.getString(0);
            }
        } catch (Exception ignored) {
        }
        return "voicebank.zip";
    }

    private static String stripZipExt(String name) {
        String n = name.trim();
        if (n.toLowerCase(Locale.ROOT).endsWith(".zip")) {
            return n.substring(0, n.length() - 4);
        }
        return n;
    }

    @PluginMethod
    public void deleteVoicebank(PluginCall call) {
        String id = call.getString("id", "").trim();
        String clean = SvsVoicebankRegistry.sanitizeVoicebankId(id);
        if (clean.isEmpty() || id.contains("..") || id.contains("/") || id.contains("\\")) {
            call.reject("非法声库 ID");
            return;
        }
        ioExecutor.execute(() -> {
            try {
                if (engine != null) engine.unload();
                File target = new File(vbDir, clean);
                SvsVoicebankRegistry.deleteRecursive(target);
                if (engine != null) engine.clearCache();
                JSObject ret = new JSObject();
                ret.put("ok", true);
                call.resolve(ret);
            } catch (Exception ex) {
                call.reject("删除声库失败: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void clearCache(PluginCall call) {
        try {
            if (engine != null) engine.clearCache();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("清空缓存失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void unloadEngine(PluginCall call) {
        try {
            if (engine != null) engine.unload();
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("卸载模型失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void renderPhrase(PluginCall call) {
        final String wantId = call.getString("voicebankId", "").trim();
        final String lang = call.getString("lang", "auto");
        final JSObject rawExpr = call.getObject("expression");
        final SvsOnnxEngine.ExpressionParams exprParams = rawExpr != null
            ? new SvsOnnxEngine.ExpressionParams(
                rawExpr.optDouble("breathiness", 0.0),
                rawExpr.optDouble("tension", 0.0),
                rawExpr.optDouble("gender", 0.0),
                rawExpr.optDouble("velocity", 1.0),
                rawExpr.optDouble("vibratoDepth", 1.0),
                rawExpr.optBoolean("autoBreath", true)
            )
            : SvsOnnxEngine.ExpressionParams.defaults();
        final JSArray rawNotes = call.getArray("notes");
        if (rawNotes == null || rawNotes.length() == 0) {
            call.reject("乐句音符为空");
            return;
        }
        final List<SvsOnnxEngine.PhraseNote> notes = new ArrayList<>();
        try {
            for (int i = 0; i < rawNotes.length(); i++) {
                JSONObject o = rawNotes.getJSONObject(i);
                notes.add(new SvsOnnxEngine.PhraseNote(
                    o.optInt("midi", 60),
                    o.optDouble("startSec", 0.0),
                    o.optDouble("durSec", 0.25),
                    o.optString("lyric", ""),
                    o.optString("ruby", ""),
                    o.optInt("velocity", 88),
                    o.optBoolean("isGliss", false),
                    o.optBoolean("breathBefore", false)
                ));
            }
        } catch (Exception ex) {
            call.reject("解析乐句音符失败: " + ex.getMessage(), ex);
            return;
        }

        renderExecutor.execute(() -> {
            try {
                SvsVoicebankRegistry.VoicebankInfo target = null;
                for (SvsVoicebankRegistry.VoicebankInfo vb : SvsVoicebankRegistry.listVoicebanks(vbDir)) {
                    if (vb.installed && (wantId.isEmpty() && vb.ready || vb.id.equals(wantId))) {
                        target = vb;
                        break;
                    }
                }
                if (target == null) {
                    call.reject("未安装本机 DiffSinger 声库 " + wantId + "，请先在「歌声合成」面板下载或导入声库");
                    return;
                }
                if (!target.ready) {
                    call.reject("声库 " + target.name + " 未就绪：" + target.missingReason);
                    return;
                }
                String stamp = (target.installedAt != null ? target.installedAt : "") + "|" + target.sizeBytes;
                SvsOnnxEngine.RenderResult res = engine.renderPhrase(
                    new File(target.installDir),
                    target.id,
                    stamp,
                    target.name,
                    lang,
                    notes,
                    exprParams
                );
                JSObject ret = new JSObject();
                ret.put("filePath", res.filePath);
                ret.put("cacheHit", res.cacheHit);
                ret.put("singer", res.singer);
                ret.put("sampleRate", res.sampleRate);
                ret.put("frames", res.frames);
                ret.put("durationSec", res.durationSec);
                ret.put("padPreSec", res.padPreSec);
                call.resolve(ret);
            } catch (Exception ex) {
                call.reject(ex.getMessage() != null ? ex.getMessage() : "端侧 DiffSinger 渲染失败", ex);
            }
        });
    }
}
