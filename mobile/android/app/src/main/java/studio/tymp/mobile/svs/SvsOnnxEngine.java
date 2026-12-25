package studio.tymp.mobile.svs;

import ai.onnxruntime.NodeInfo;
import ai.onnxruntime.OnnxJavaType;
import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OnnxValue;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtException;
import ai.onnxruntime.OrtSession;
import ai.onnxruntime.TensorInfo;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.LongBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Native Android DiffSinger ONNX inference engine (Apache-2.0).
 * - Strict concurrency-1 lock; max 1 voicebank loaded in RAM at once
 * - 90-second idle auto-unload + external unload() hook for onTrimMemory()
 * - Direct disk-path OrtSession loading (avoids copying 200 MB models into JVM heap)
 * - Identical P0-2 safety guards and SHA-256 WAV LRU disk cache as Go/Python worker
 */
public final class SvsOnnxEngine {
    public static final int MAX_PHRASE_FRAMES = 4096;
    public static final int MAX_PHRASE_NOTES = 256;
    public static final double MAX_NOTE_DUR_SEC = 20.0;
    public static final double MAX_PHRASE_SPAN_SEC = 30.0;
    public static final long DEFAULT_MAX_CACHE_BYTES = 256L * 1024L * 1024L; // 256 MiB on mobile
    public static final long IDLE_UNLOAD_SECONDS = 90L;

    public static final class ExpressionParams {
        public final double breathiness;
        public final double tension;
        public final double gender;
        public final double velocity;
        public final double vibratoDepth;
        public final boolean autoBreath;

        public ExpressionParams(double breathiness, double tension, double gender, double velocity, double vibratoDepth, boolean autoBreath) {
            this.breathiness = Math.max(-1.0, Math.min(1.0, breathiness));
            this.tension = Math.max(-1.0, Math.min(1.0, tension));
            this.gender = Math.max(-1.0, Math.min(1.0, gender));
            this.velocity = Math.max(0.5, Math.min(1.5, velocity > 0 ? velocity : 1.0));
            this.vibratoDepth = Math.max(0.0, Math.min(2.0, vibratoDepth));
            this.autoBreath = autoBreath;
        }

        public static ExpressionParams defaults() {
            return new ExpressionParams(0.0, 0.0, 0.0, 1.0, 1.0, true);
        }
    }

    public static final class PhraseNote {
        public final int midi;
        public final double startSec;
        public final double durSec;
        public final String lyric;
        public final String ruby;
        public final int velocity;
        public final boolean isGliss;
        public final boolean breathBefore;

        public PhraseNote(int midi, double startSec, double durSec, String lyric, String ruby) {
            this(midi, startSec, durSec, lyric, ruby, 88, false, false);
        }

        public PhraseNote(int midi, double startSec, double durSec, String lyric, String ruby, int velocity, boolean isGliss, boolean breathBefore) {
            this.midi = midi;
            this.startSec = startSec;
            this.durSec = durSec;
            this.lyric = lyric == null ? "" : lyric;
            this.ruby = ruby == null ? "" : ruby;
            this.velocity = velocity > 0 ? velocity : 88;
            this.isGliss = isGliss;
            this.breathBefore = breathBefore;
        }
    }

    public static final class RenderResult {
        public final String filePath;
        public final boolean cacheHit;
        public final String singer;
        public final int sampleRate;
        public final int frames;
        public final double durationSec;
        public final double padPreSec;

        public RenderResult(String filePath, boolean cacheHit, String singer, int sampleRate, int frames, double durationSec, double padPreSec) {
            this.filePath = filePath;
            this.cacheHit = cacheHit;
            this.singer = singer;
            this.sampleRate = sampleRate;
            this.frames = frames;
            this.durationSec = durationSec;
            this.padPreSec = padPreSec;
        }
    }

    private static final class LoadedVoicebank {
        final String key;
        final SvsVoicebankRegistry.InspectResult meta;
        final SvsPhonemizer phonemizer;
        final OrtSession acoustic;
        final OrtSession vocoder;

        LoadedVoicebank(String key, SvsVoicebankRegistry.InspectResult meta, SvsPhonemizer phonemizer, OrtSession acoustic, OrtSession vocoder) {
            this.key = key;
            this.meta = meta;
            this.phonemizer = phonemizer;
            this.acoustic = acoustic;
            this.vocoder = vocoder;
        }

        void closeQuietly() {
            try { acoustic.close(); } catch (Throwable ignored) {}
            try { vocoder.close(); } catch (Throwable ignored) {}
        }
    }

    private final File cacheDir;
    private final long maxCacheBytes;
    private final SvsPhonemizer.HanziTable hanziTable;
    private final SvsPhonemizer.HanziTable jyutpingTable;
    private final Object renderLock = new Object();
    private final ScheduledExecutorService idleScheduler = Executors.newSingleThreadScheduledExecutor();

    private OrtEnvironment ortEnv;
    private LoadedVoicebank activeVb;
    private ScheduledFuture<?> idleTask;
    private boolean closed;

    public SvsOnnxEngine(File cacheDir, long maxCacheBytes, SvsPhonemizer.HanziTable hanziTable) {
        this(cacheDir, maxCacheBytes, hanziTable, null);
    }

    public SvsOnnxEngine(File cacheDir, long maxCacheBytes, SvsPhonemizer.HanziTable hanziTable, SvsPhonemizer.HanziTable jyutpingTable) {
        this.cacheDir = cacheDir;
        this.maxCacheBytes = maxCacheBytes > 0 ? maxCacheBytes : DEFAULT_MAX_CACHE_BYTES;
        this.hanziTable = hanziTable;
        this.jyutpingTable = jyutpingTable;
        if (cacheDir != null && !cacheDir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            cacheDir.mkdirs();
        }
    }

    public boolean isLoaded() {
        synchronized (renderLock) {
            return activeVb != null;
        }
    }

    public boolean isOnnxRuntimeAvailable() {
        try {
            OrtEnvironment env = OrtEnvironment.getEnvironment();
            return env != null;
        } catch (Throwable ignored) {
            return false;
        }
    }

    public void unload() {
        synchronized (renderLock) {
            cancelIdleTimerLocked();
            if (activeVb != null) {
                activeVb.closeQuietly();
                activeVb = null;
            }
        }
    }

    public void close() {
        synchronized (renderLock) {
            closed = true;
            cancelIdleTimerLocked();
            if (activeVb != null) {
                activeVb.closeQuietly();
                activeVb = null;
            }
        }
        idleScheduler.shutdownNow();
    }

    private void cancelIdleTimerLocked() {
        if (idleTask != null) {
            idleTask.cancel(false);
            idleTask = null;
        }
    }

    private void resetIdleTimerLocked() {
        cancelIdleTimerLocked();
        if (closed) return;
        idleTask = idleScheduler.schedule(this::unload, IDLE_UNLOAD_SECONDS, TimeUnit.SECONDS);
    }

    public static void validateNotes(List<PhraseNote> notes) {
        if (notes == null || notes.isEmpty()) {
            throw new IllegalArgumentException("乐句音符为空");
        }
        if (notes.size() > MAX_PHRASE_NOTES) {
            throw new IllegalArgumentException("单次乐句渲染音符数超过 " + MAX_PHRASE_NOTES + " 上限");
        }
        double minStart = Double.POSITIVE_INFINITY;
        double maxEnd = Double.NEGATIVE_INFINITY;
        for (int i = 0; i < notes.size(); i++) {
            PhraseNote n = notes.get(i);
            if (n.midi < 0 || n.midi > 127) {
                throw new IllegalArgumentException("音符 #" + i + " MIDI 音高 " + n.midi + " 超出 [0, 127]");
            }
            if (!Double.isFinite(n.startSec) || n.startSec < 0) {
                throw new IllegalArgumentException("音符 #" + i + " 起始时间非法");
            }
            if (!Double.isFinite(n.durSec) || n.durSec <= 0 || n.durSec > MAX_NOTE_DUR_SEC) {
                throw new IllegalArgumentException("音符 #" + i + " 时值超出 (0, " + MAX_NOTE_DUR_SEC + "s] 范围");
            }
            if (n.startSec < minStart) minStart = n.startSec;
            double end = n.startSec + n.durSec;
            if (end > maxEnd) maxEnd = end;
        }
        if (maxEnd - minStart > MAX_PHRASE_SPAN_SEC) {
            throw new IllegalArgumentException(String.format(Locale.US,
                "单次乐句跨度 %.1fs 超过 %.0fs 安全上限", maxEnd - minStart, MAX_PHRASE_SPAN_SEC));
        }
    }

    public static String cacheKeyForRequest(String vbId, String vbStamp, String lang, List<PhraseNote> notes) {
        return cacheKeyForRequest(vbId, vbStamp, lang, notes, ExpressionParams.defaults());
    }

    public static String cacheKeyForRequest(String vbId, String vbStamp, String lang, List<PhraseNote> notes, ExpressionParams expr) {
        ExpressionParams ex = expr != null ? expr : ExpressionParams.defaults();
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            StringBuilder sb = new StringBuilder();
            sb.append("v160|").append(vbId).append('|').append(vbStamp).append('|').append(lang).append('|')
              .append(Math.round(ex.breathiness * 100)).append(',')
              .append(Math.round(ex.tension * 100)).append(',')
              .append(Math.round(ex.gender * 100)).append(',')
              .append(Math.round(ex.velocity * 100)).append(',')
              .append(Math.round(ex.vibratoDepth * 100)).append(',')
              .append(ex.autoBreath ? '1' : '0').append('|');
            for (PhraseNote n : notes) {
                sb.append(n.midi).append(',')
                  .append(Math.round(n.startSec * 1000.0)).append(',')
                  .append(Math.round(n.durSec * 1000.0)).append(',')
                  .append(n.lyric).append(',')
                  .append(n.ruby).append(',')
                  .append(n.velocity).append(',')
                  .append(n.isGliss ? '1' : '0').append(',')
                  .append(n.breathBefore ? '1' : '0').append(';');
            }
            byte[] dig = md.digest(sb.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(dig.length * 2);
            for (byte b : dig) hex.append(String.format(Locale.US, "%02x", b & 0xFF));
            return hex.toString();
        } catch (Exception ex2) {
            return String.valueOf((vbId + vbStamp + lang + notes.size()).hashCode());
        }
    }

    public long[] cacheStats() {
        long count = 0;
        long bytes = 0;
        if (cacheDir != null && cacheDir.isDirectory()) {
            File[] files = cacheDir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (f.isFile() && f.getName().endsWith(".wav")) {
                        count++;
                        bytes += f.length();
                    }
                }
            }
        }
        return new long[]{count, bytes, maxCacheBytes};
    }

    public void clearCache() {
        if (cacheDir == null || !cacheDir.isDirectory()) return;
        File[] files = cacheDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.isFile() && (f.getName().endsWith(".wav") || f.getName().startsWith(".svs_"))) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    public void pruneCache() {
        if (cacheDir == null || !cacheDir.isDirectory()) return;
        File[] raw = cacheDir.listFiles((d, name) -> name.endsWith(".wav"));
        if (raw == null || raw.length == 0) return;
        long total = 0;
        for (File f : raw) total += f.length();
        if (total <= maxCacheBytes) return;
        Arrays.sort(raw, Comparator.comparingLong(File::lastModified));
        for (File f : raw) {
            if (total <= maxCacheBytes) break;
            long sz = f.length();
            if (f.delete()) total -= sz;
        }
    }

    public static byte[] buildPcm16MonoWav(float[] samples, int sampleRate) {
        int n = samples == null ? 0 : samples.length;
        float peak = 0f;
        for (int i = 0; i < n; i++) {
            float v = samples[i];
            if (!Float.isFinite(v)) v = 0f;
            float a = Math.abs(v);
            if (a > peak) peak = a;
        }
        float scale = (peak > 0.98f && Float.isFinite(peak)) ? (0.95f / peak) : 1.0f;
        int dataBytes = n * 2;
        ByteBuffer bb = ByteBuffer.allocate(44 + dataBytes).order(ByteOrder.LITTLE_ENDIAN);
        bb.put((byte) 'R').put((byte) 'I').put((byte) 'F').put((byte) 'F');
        bb.putInt(36 + dataBytes);
        bb.put((byte) 'W').put((byte) 'A').put((byte) 'V').put((byte) 'E');
        bb.put((byte) 'f').put((byte) 'm').put((byte) 't').put((byte) ' ');
        bb.putInt(16);          // PCM chunk size
        bb.putShort((short) 1); // PCM format
        bb.putShort((short) 1); // mono
        bb.putInt(sampleRate);
        bb.putInt(sampleRate * 2); // byte rate
        bb.putShort((short) 2);    // block align
        bb.putShort((short) 16);   // bits per sample
        bb.put((byte) 'd').put((byte) 'a').put((byte) 't').put((byte) 'a');
        bb.putInt(dataBytes);
        for (int i = 0; i < n; i++) {
            float v = samples[i];
            if (!Float.isFinite(v)) v = 0f;
            float scaled = Math.max(-32768f, Math.min(32767f, v * scale * 32767f));
            bb.putShort((short) Math.round(scaled));
        }
        return bb.array();
    }

    private LoadedVoicebank ensureVoicebankLoadedLocked(File vbDir) throws OrtException, IOException {
        if (closed) throw new IOException("SVS 引擎已关闭");
        String key = vbDir.getCanonicalPath();
        if (activeVb != null && activeVb.key.equals(key)) {
            return activeVb;
        }
        if (activeVb != null) {
            activeVb.closeQuietly();
            activeVb = null;
        }
        SvsVoicebankRegistry.InspectResult meta = SvsVoicebankRegistry.inspectVoicebank(vbDir);
        if (!meta.ready || meta.acousticPath == null || meta.vocoderPath == null) {
            throw new IOException("声库未就绪：" + meta.missingReason);
        }
        Map<String, Object> dsCfg = SvsVoicebankRegistry.loadYamlSafe(new File(meta.root, "dsconfig.yaml"));
        SvsPhonemizer phonemizer = new SvsPhonemizer(hanziTable, jyutpingTable);
        phonemizer.loadVoicebankAssets(meta.root, meta.baseDir, dsCfg, meta);

        if (ortEnv == null) {
            ortEnv = OrtEnvironment.getEnvironment();
        }
        int threads = Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors()));
        OrtSession.SessionOptions opts = new OrtSession.SessionOptions();
        OrtSession acoustic = null;
        OrtSession vocoder = null;
        try {
            opts.setIntraOpNumThreads(threads);
            opts.setInterOpNumThreads(1);
            opts.setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT);
            acoustic = ortEnv.createSession(meta.acousticPath.getAbsolutePath(), opts);
            vocoder = ortEnv.createSession(meta.vocoderPath.getAbsolutePath(), opts);
        } catch (Throwable ex) {
            if (acoustic != null) { try { acoustic.close(); } catch (Throwable ignored) {} }
            if (vocoder != null) { try { vocoder.close(); } catch (Throwable ignored) {} }
            if (ex instanceof OrtException) throw (OrtException) ex;
            throw new IOException("加载 ONNX 模型失败: " + ex.getMessage(), ex);
        } finally {
            try { opts.close(); } catch (Throwable ignored) {}
        }
        activeVb = new LoadedVoicebank(key, meta, phonemizer, acoustic, vocoder);
        return activeVb;
    }

    private static int readWavSampleRate(File wavFile) {
        try (java.io.FileInputStream fis = new java.io.FileInputStream(wavFile)) {
            byte[] hdr = new byte[28];
            if (fis.read(hdr) == 28) {
                int sr = ByteBuffer.wrap(hdr).order(ByteOrder.LITTLE_ENDIAN).getInt(24);
                if (sr >= 8000 && sr <= 192000) return sr;
            }
        } catch (Exception ignored) {
        }
        return 44100;
    }

    public RenderResult renderPhrase(
        File vbDir,
        String vbId,
        String vbStamp,
        String vbName,
        String lang,
        List<PhraseNote> notes
    ) throws Exception {
        return renderPhrase(vbDir, vbId, vbStamp, vbName, lang, notes, ExpressionParams.defaults());
    }

    public RenderResult renderPhrase(
        File vbDir,
        String vbId,
        String vbStamp,
        String vbName,
        String lang,
        List<PhraseNote> notes,
        ExpressionParams expr
    ) throws Exception {
        validateNotes(notes);
        ExpressionParams ex = expr != null ? expr : ExpressionParams.defaults();
        String effLang = (lang == null || lang.trim().isEmpty()) ? "auto" : lang.trim().toLowerCase(Locale.ROOT);
        String cacheKey = cacheKeyForRequest(vbId, vbStamp, effLang, notes, ex);
        File cachedFile = new File(cacheDir, cacheKey + ".wav");
        if (cachedFile.isFile() && cachedFile.length() > 44) {
            //noinspection ResultOfMethodCallIgnored
            cachedFile.setLastModified(System.currentTimeMillis());
            int sr = readWavSampleRate(cachedFile);
            int frames = (int) ((cachedFile.length() - 44L) / 2L);
            return new RenderResult(cachedFile.getAbsolutePath(), true, vbName, sr, frames, frames / (double) sr, 0.06);
        }

        synchronized (renderLock) {
            if (cachedFile.isFile() && cachedFile.length() > 44) {
                int sr = readWavSampleRate(cachedFile);
                int frames = (int) ((cachedFile.length() - 44L) / 2L);
                return new RenderResult(cachedFile.getAbsolutePath(), true, vbName, sr, frames, frames / (double) sr, 0.06);
            }
            cancelIdleTimerLocked();
            try {
                LoadedVoicebank rt = ensureVoicebankLoadedLocked(vbDir);
                return renderPhraseLocked(rt, vbName, effLang, notes, ex, cachedFile);
            } finally {
                resetIdleTimerLocked();
            }
        }
    }

    private RenderResult renderPhraseLocked(
        LoadedVoicebank rt,
        String vbName,
        String lang,
        List<PhraseNote> notes,
        ExpressionParams ex,
        File outWav
    ) throws Exception {
        int sampleRate = rt.meta.sampleRate;
        int hopSize = rt.meta.hopSize;
        double frameSec = hopSize / (double) sampleRate;

        double t0 = Double.POSITIVE_INFINITY;
        double tEnd = Double.NEGATIVE_INFINITY;
        for (PhraseNote n : notes) {
            if (n.startSec < t0) t0 = n.startSec;
            double e = n.startSec + Math.max(0.05, n.durSec);
            if (e > tEnd) tEnd = e;
        }
        double padPre = 0.06;
        double padPost = 0.14;
        double totalSec = Math.max(0.25, (tEnd - t0) + padPre + padPost);
        int totalFrames = Math.max(8, (int) Math.round(totalSec / frameSec));
        if (totalFrames > MAX_PHRASE_FRAMES) {
            throw new IllegalArgumentException("乐句帧数超过安全上限 (" + totalFrames + " > " + MAX_PHRASE_FRAMES + ")");
        }

        List<Long> tokensList = new ArrayList<>();
        List<Long> langsList = new ArrayList<>();
        List<Long> dursList = new ArrayList<>();
        float[] f0 = new float[totalFrames];
        float[] energyCurve = new float[totalFrames];
        float[] breathCurve = new float[totalFrames];
        float[] tensionCurve = new float[totalFrames];
        Arrays.fill(energyCurve, -12.0f);
        Arrays.fill(breathCurve, (float) (-30.0 + ex.breathiness * 14.0));
        Arrays.fill(tensionCurve, (float) (ex.tension * 0.45));

        int[] sp = rt.phonemizer.lookupPhoneme("SP", lang);
        int[] ap = rt.phonemizer.lookupPhoneme("AP", lang);
        boolean canAutoBreath = ex.autoBreath && rt.phonemizer.hasDistinctAP();
        int[] lastVowel = rt.phonemizer.lookupPhoneme("a", lang);
        int cursorFrame = 0;

        List<PhraseNote> ordered = new ArrayList<>(notes);
        ordered.sort((a, b) -> {
            int c = Double.compare(a.startSec, b.startSec);
            return c != 0 ? c : Integer.compare(b.midi, a.midi);
        });

        for (int idxN = 0; idxN < ordered.size(); idxN++) {
            PhraseNote n = ordered.get(idxN);
            if (cursorFrame >= totalFrames) break;
            double sSec = n.startSec - t0 + padPre;
            double dSec = Math.max(0.05, n.durSec);
            int rawStart = (int) Math.round(sSec / frameSec);
            int rawEnd = (int) Math.round((sSec + dSec) / frameSec);
            if (rawStart < cursorFrame && rawEnd <= cursorFrame) continue;
            int fStart = Math.max(cursorFrame, Math.min(totalFrames - 1, rawStart));
            int fEnd = Math.max(fStart + 1, Math.min(totalFrames, rawEnd));
            if (fEnd <= fStart || fStart >= totalFrames) continue;

            if (fStart > cursorFrame) {
                int gapFr = fStart - cursorFrame;
                boolean wantBreath = canAutoBreath && gapFr >= 2 && (n.breathBefore || gapFr * frameSec >= 0.35);
                int apFr = wantBreath ? Math.min(gapFr, Math.min((int) Math.round(0.16 / frameSec), Math.max(1, (int) (gapFr * 0.55)))) : 0;
                int spFr = gapFr - apFr;
                if (spFr > 0) {
                    tokensList.add((long) sp[0]);
                    langsList.add((long) sp[1]);
                    dursList.add((long) spFr);
                }
                if (apFr > 0) {
                    tokensList.add((long) ap[0]);
                    langsList.add((long) ap[1]);
                    dursList.add((long) apFr);
                }
            }

            double hz = 440.0 * Math.pow(2.0, (n.midi - 69.0) / 12.0);
            int nFrames = fEnd - fStart;
            double nextHz = (idxN + 1 < ordered.size())
                ? 440.0 * Math.pow(2.0, (ordered.get(idxN + 1).midi - 69.0) / 12.0) : hz;
            double normVel = Math.max(0.25, Math.min(1.25, n.velocity / 96.0));
            float dynE = (float) (-12.0 + (normVel - 0.9) * 14.0);
            float dynB = (float) (-30.0 + ex.breathiness * 14.0 + (1.0 - normVel) * 6.0);
            float dynT = (float) (ex.tension * 0.45 + (normVel - 0.9) * 0.25);

            for (int fi = 0; fi < nFrames; fi++) {
                double curHz = hz;
                if (n.isGliss && idxN + 1 < ordered.size() && fi >= (int) (nFrames * 0.45)) {
                    int g0 = (int) (nFrames * 0.45);
                    double u = (fi - g0) / (double) Math.max(1, nFrames - g0);
                    double sm = u * u * (3.0 - 2.0 * u);
                    curHz = hz * Math.pow(nextHz / Math.max(1.0, hz), sm);
                } else if (dSec >= 0.30 && nFrames > 1 && ex.vibratoDepth > 0.0) {
                    double t = fi * frameSec;
                    double env = Math.max(0.0, Math.min(1.0, (t - 0.12) / 0.18));
                    double vib = 1.0 + 0.0085 * ex.vibratoDepth * env * Math.sin(2.0 * Math.PI * 5.4 * t);
                    curHz = hz * vib;
                }
                f0[fStart + fi] = (float) curHz;
                energyCurve[fStart + fi] = dynE;
                breathCurve[fStart + fi] = dynB;
                tensionCurve[fStart + fi] = dynT;
            }

            SvsPhonemizer.PhoneResult pr = rt.phonemizer.noteToPhones(n.lyric, n.ruby, lang);
            if (pr.phones.isEmpty()) {
                tokensList.add((long) lastVowel[0]);
                langsList.add((long) lastVowel[1]);
                dursList.add((long) nFrames);
            } else {
                int[] phDurs = SvsPhonemizer.allocatePhoneDurations(pr.phones, nFrames, frameSec);
                for (int pi = 0; pi < phDurs.length && pi < pr.phones.size(); pi++) {
                    int[] pid = rt.phonemizer.lookupPhoneme(pr.phones.get(pi), pr.effectiveLang);
                    tokensList.add((long) pid[0]);
                    langsList.add((long) pid[1]);
                    dursList.add((long) phDurs[pi]);
                    lastVowel = pid;
                }
            }
            cursorFrame = fEnd;
        }

        if (cursorFrame < totalFrames) {
            tokensList.add((long) sp[0]);
            langsList.add((long) sp[1]);
            dursList.add((long) (totalFrames - cursorFrame));
        }

        // Exact frame-sum invariant
        long durSum = 0;
        for (long d : dursList) durSum += d;
        long diff = totalFrames - durSum;
        if (diff != 0 && !dursList.isEmpty()) {
            int lastIdx = dursList.size() - 1;
            dursList.set(lastIdx, Math.max(1L, dursList.get(lastIdx) + diff));
        }

        // Linearly interpolate f0 across unvoiced frames
        interpolateF0(f0);

        int seqLen = tokensList.size();
        long[] tokensArr = new long[seqLen];
        long[] langsArr = new long[seqLen];
        long[] dursArr = new long[seqLen];
        for (int i = 0; i < seqLen; i++) {
            tokensArr[i] = tokensList.get(i);
            langsArr[i] = langsList.get(i);
            dursArr[i] = dursList.get(i);
        }

        Map<String, OnnxTensor> acInputs = new HashMap<>();
        OrtSession.Result acResult = null;
        Map<String, OnnxTensor> vocInputs = new HashMap<>();
        OrtSession.Result vocResult = null;
        try {
            Map<String, NodeInfo> acInfoMap = rt.acoustic.getInputInfo();
            float maxDepth = rt.meta.maxDepth > 0 ? rt.meta.maxDepth : 1.0f;
            for (Map.Entry<String, NodeInfo> entry : acInfoMap.entrySet()) {
                String name = entry.getKey();
                TensorInfo ti = entry.getValue().getInfo() instanceof TensorInfo
                    ? (TensorInfo) entry.getValue().getInfo() : null;
                switch (name) {
                    case "tokens":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, LongBuffer.wrap(tokensArr), new long[]{1, seqLen}));
                        break;
                    case "languages":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, LongBuffer.wrap(langsArr), new long[]{1, seqLen}));
                        break;
                    case "durations":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, LongBuffer.wrap(dursArr), new long[]{1, seqLen}));
                        break;
                    case "f0":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(f0), new long[]{1, totalFrames}));
                        break;
                    case "speedup":
                    case "steps":
                        acInputs.put(name, makeScalarOr1d(ortEnv, ti, 10.0, true));
                        break;
                    case "depth": {
                        boolean isInt = ti != null && (ti.type == OnnxJavaType.INT64 || ti.type == OnnxJavaType.INT32);
                        if (isInt) {
                            int dInt = Math.max(10, ((int) Math.round(Math.min(1.0f, maxDepth) * 1000.0) / 10) * 10);
                            acInputs.put(name, makeScalarOr1d(ortEnv, ti, dInt, true));
                        } else {
                            acInputs.put(name, makeScalarOr1d(ortEnv, ti, Math.min(1.0f, maxDepth), false));
                        }
                        break;
                    }
                    case "velocity":
                        acInputs.put(name, fill2dFloat(ortEnv, totalFrames, (float) ex.velocity));
                        break;
                    case "breathiness":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(breathCurve), new long[]{1, totalFrames}));
                        break;
                    case "energy":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(energyCurve), new long[]{1, totalFrames}));
                        break;
                    case "voicing":
                        acInputs.put(name, fill2dFloat(ortEnv, totalFrames, -6.0f));
                        break;
                    case "gender":
                        acInputs.put(name, fill2dFloat(ortEnv, totalFrames, (float) (ex.gender * 0.35)));
                        break;
                    case "tension":
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(tensionCurve), new long[]{1, totalFrames}));
                        break;
                    case "mouth_opening":
                        acInputs.put(name, fill2dFloat(ortEnv, totalFrames, 0.0f));
                        break;
                    case "spk_embed": {
                        int dim = 256;
                        if (ti != null && ti.getShape().length > 0 && ti.getShape()[ti.getShape().length - 1] > 0) {
                            dim = (int) ti.getShape()[ti.getShape().length - 1];
                        }
                        float[] spkBuf = new float[totalFrames * dim];
                        float[] vec = rt.phonemizer.getSpeakerEmbedding();
                        if (vec != null && vec.length == dim) {
                            for (int f = 0; f < totalFrames; f++) {
                                System.arraycopy(vec, 0, spkBuf, f * dim, dim);
                            }
                        }
                        acInputs.put(name, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(spkBuf), new long[]{1, totalFrames, dim}));
                        break;
                    }
                    default:
                        break;
                }
            }

            acResult = rt.acoustic.run(acInputs);
            OnnxTensor melTensor = (OnnxTensor) acResult.get(0);
            long[] melShape = melTensor.getInfo().getShape();
            float[] melFlat = extractFlatFloats(melTensor);
            int melFrames;
            int melBins;
            if (melShape.length == 2) {
                melFrames = (int) melShape[0];
                melBins = (int) melShape[1];
            } else if (melShape.length >= 3) {
                melFrames = (int) melShape[1];
                melBins = (int) melShape[2];
            } else {
                throw new IOException("声学模型输出 mel 维度异常: " + Arrays.toString(melShape));
            }

            // Convert mel_base between acoustic and vocoder (e <-> 10)
            if ("e".equals(rt.meta.acousticMelBase) && "10".equals(rt.meta.vocoderMelBase)) {
                for (int i = 0; i < melFlat.length; i++) melFlat[i] *= 0.4342944819f;
            } else if ("10".equals(rt.meta.acousticMelBase) && "e".equals(rt.meta.vocoderMelBase)) {
                for (int i = 0; i < melFlat.length; i++) melFlat[i] *= 2.3025850930f;
            }

            float[] f0Voc = new float[melFrames];
            if (f0.length >= melFrames) {
                System.arraycopy(f0, 0, f0Voc, 0, melFrames);
            } else {
                System.arraycopy(f0, 0, f0Voc, 0, f0.length);
                float edge = f0.length > 0 ? f0[f0.length - 1] : 261.63f;
                Arrays.fill(f0Voc, f0.length, melFrames, edge);
            }

            for (String vName : rt.vocoder.getInputNames()) {
                if ("mel".equals(vName)) {
                    vocInputs.put(vName, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(melFlat), new long[]{1, melFrames, melBins}));
                } else if ("f0".equals(vName)) {
                    vocInputs.put(vName, OnnxTensor.createTensor(ortEnv, FloatBuffer.wrap(f0Voc), new long[]{1, melFrames}));
                }
            }

            vocResult = rt.vocoder.run(vocInputs);
            OnnxTensor wavTensor = (OnnxTensor) vocResult.get(0);
            float[] pcm = extractFlatFloats(wavTensor);
            byte[] wavBytes = buildPcm16MonoWav(pcm, sampleRate);

            if (outWav.getParentFile() != null && !outWav.getParentFile().exists()) {
                //noinspection ResultOfMethodCallIgnored
                outWav.getParentFile().mkdirs();
            }
            File tmp = new File(outWav.getParentFile(), ".svs_" + System.nanoTime() + ".wav");
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(wavBytes);
            }
            if (!tmp.renameTo(outWav)) {
                // Fallback copy if rename collides
                try (FileOutputStream fos = new FileOutputStream(outWav)) {
                    fos.write(wavBytes);
                }
                //noinspection ResultOfMethodCallIgnored
                tmp.delete();
            }
            pruneCache();
            return new RenderResult(outWav.getAbsolutePath(), false, vbName, sampleRate, pcm.length,
                pcm.length / (double) sampleRate, padPre);
        } finally {
            if (vocResult != null) { try { vocResult.close(); } catch (Throwable ignored) {} }
            for (OnnxTensor t : vocInputs.values()) { try { t.close(); } catch (Throwable ignored) {} }
            if (acResult != null) { try { acResult.close(); } catch (Throwable ignored) {} }
            for (OnnxTensor t : acInputs.values()) { try { t.close(); } catch (Throwable ignored) {} }
        }
    }

    private static void interpolateF0(float[] f0) {
        int n = f0.length;
        int firstV = -1;
        int lastV = -1;
        for (int i = 0; i < n; i++) {
            if (f0[i] > 1.0f) {
                if (firstV < 0) firstV = i;
                lastV = i;
            }
        }
        if (firstV < 0) {
            Arrays.fill(f0, 261.63f);
            return;
        }
        for (int i = 0; i < firstV; i++) f0[i] = f0[firstV];
        for (int i = lastV + 1; i < n; i++) f0[i] = f0[lastV];
        int prev = firstV;
        for (int i = firstV + 1; i <= lastV; i++) {
            if (f0[i] > 1.0f) {
                int gap = i - prev;
                if (gap > 1) {
                    float v0 = f0[prev];
                    float v1 = f0[i];
                    for (int k = 1; k < gap; k++) {
                        f0[prev + k] = v0 + (v1 - v0) * (k / (float) gap);
                    }
                }
                prev = i;
            }
        }
    }

    private static OnnxTensor makeScalarOr1d(OrtEnvironment env, TensorInfo ti, double val, boolean defaultInt) throws OrtException {
        boolean isInt = ti != null
            ? (ti.type == OnnxJavaType.INT64 || ti.type == OnnxJavaType.INT32)
            : defaultInt;
        boolean is1d = ti != null && ti.getShape().length >= 1;
        long[] shape = is1d ? new long[]{1} : new long[0];
        if (isInt) {
            if (ti != null && ti.type == OnnxJavaType.INT32) {
                int[] arr = new int[]{(int) Math.round(val)};
                return OnnxTensor.createTensor(env, java.nio.IntBuffer.wrap(arr), shape);
            }
            long[] arr = new long[]{Math.round(val)};
            return OnnxTensor.createTensor(env, LongBuffer.wrap(arr), shape);
        }
        float[] arr = new float[]{(float) val};
        return OnnxTensor.createTensor(env, FloatBuffer.wrap(arr), shape);
    }

    private static OnnxTensor fill2dFloat(OrtEnvironment env, int totalFrames, float val) throws OrtException {
        float[] buf = new float[totalFrames];
        if (val != 0.0f) Arrays.fill(buf, val);
        return OnnxTensor.createTensor(env, FloatBuffer.wrap(buf), new long[]{1, totalFrames});
    }

    private static float[] extractFlatFloats(OnnxTensor tensor) {
        FloatBuffer fb = tensor.getFloatBuffer();
        if (fb != null) {
            float[] out = new float[fb.remaining()];
            fb.get(out);
            return out;
        }
        return new float[0];
    }
}
