package studio.tymp.mobile.svs;

import android.os.StatFs;

import org.json.JSONArray;
import org.json.JSONObject;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.Date;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Client-side OpenVPI DiffSinger voicebank registry, safe streaming downloader
 * (with explicit HTTP 307/308 redirect + mirror fallback), and Zip-Slip protected
 * streaming extractor for Android.
 */
public final class SvsVoicebankRegistry {
    public static final long MAX_ZIP_EXTRACT_BYTES = 1600L * 1024L * 1024L; // 1.6 GiB
    public static final int MAX_ZIP_FILES = 8192;
    public static final int MAX_REDIRECTS = 8;
    public static final int CONNECT_TIMEOUT_MS = 15_000;
    public static final int READ_TIMEOUT_MS = 35_000;
    public static final long MIN_FREE_STORAGE_BYTES = 512L * 1024L * 1024L; // 512 MiB

    public interface ProgressCallback {
        void onProgress(String state, int percent, long downloadedBytes, long totalBytes, String message);
    }

    public static final class VoicebankInfo {
        public String id = "";
        public String name = "";
        public List<String> languages = new ArrayList<>();
        public int approxSizeMb;
        public String homepage = "";
        public String downloadUrl = "";
        public List<String> mirrorUrls = new ArrayList<>();
        public String license = "";
        public String attribution = "";
        public String description = "";
        public boolean preset;
        public boolean installed;
        public boolean ready;
        public String installDir = "";
        public String installedAt = "";
        public long sizeBytes;
        public int sampleRate = 44100;
        public String missingReason = "";

        public VoicebankInfo copy() {
            VoicebankInfo c = new VoicebankInfo();
            c.id = id;
            c.name = name;
            c.languages = new ArrayList<>(languages);
            c.approxSizeMb = approxSizeMb;
            c.homepage = homepage;
            c.downloadUrl = downloadUrl;
            c.mirrorUrls = new ArrayList<>(mirrorUrls);
            c.license = license;
            c.attribution = attribution;
            c.description = description;
            c.preset = preset;
            c.installed = installed;
            c.ready = ready;
            c.installDir = installDir;
            c.installedAt = installedAt;
            c.sizeBytes = sizeBytes;
            c.sampleRate = sampleRate;
            c.missingReason = missingReason;
            return c;
        }

        public JSONObject toJson() {
            JSONObject o = new JSONObject();
            try {
                o.put("id", id);
                o.put("name", name);
                JSONArray la = new JSONArray();
                for (String l : languages) la.put(l);
                o.put("languages", la);
                if (approxSizeMb > 0) o.put("approxSizeMb", approxSizeMb);
                if (homepage != null && !homepage.isEmpty()) o.put("homepage", homepage);
                if (downloadUrl != null && !downloadUrl.isEmpty()) o.put("downloadUrl", downloadUrl);
                if (mirrorUrls != null && !mirrorUrls.isEmpty()) {
                    JSONArray ma = new JSONArray();
                    for (String m : mirrorUrls) ma.put(m);
                    o.put("mirrorUrls", ma);
                }
                if (license != null && !license.isEmpty()) o.put("license", license);
                if (attribution != null && !attribution.isEmpty()) o.put("attribution", attribution);
                if (description != null && !description.isEmpty()) o.put("description", description);
                o.put("preset", preset);
                o.put("installed", installed);
                o.put("ready", ready);
                if (installDir != null && !installDir.isEmpty()) o.put("installDir", installDir);
                if (installedAt != null && !installedAt.isEmpty()) o.put("installedAt", installedAt);
                if (sizeBytes > 0) o.put("sizeBytes", sizeBytes);
                if (sampleRate > 0) o.put("sampleRate", sampleRate);
                if (missingReason != null && !missingReason.isEmpty()) o.put("missingReason", missingReason);
            } catch (Exception ignored) {
            }
            return o;
        }
    }

    public static final class InspectResult {
        public File root;
        public File baseDir;
        public boolean hasConfig;
        public File acousticPath;
        public File vocoderPath;
        public File phonemesPath;
        public File languagesPath;
        public int sampleRate = 44100;
        public int hopSize = 512;
        public String acousticMelBase = "e";
        public String vocoderMelBase = "e";
        public float maxDepth = 1.0f;
        public boolean ready;
        public long sizeBytes;
        public String missingReason = "";
    }

    private SvsVoicebankRegistry() {}

    public static List<VoicebankInfo> presetVoicebanks() {
        List<VoicebankInfo> list = new ArrayList<>();

        VoicebankInfo chiaki = new VoicebankInfo();
        chiaki.id = "chiaki-diffsinger";
        chiaki.name = "CHiAKi 千亞紀";
        chiaki.languages = Arrays.asList("mandarin", "cantonese", "japanese", "english");
        chiaki.approxSizeMb = 430;
        chiaki.homepage = "https://huggingface.co/chiakic/chiaki-diffsinger";
        chiaki.downloadUrl = "https://huggingface.co/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip";
        chiaki.mirrorUrls = Collections.singletonList(
            "https://hf-mirror.com/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip"
        );
        chiaki.license = "OpenVPI DiffSinger · chiaki_vocoder (Apache-2.0) · 免费使用需署名";
        chiaki.attribution = "Vocals: CHiAKi (DiffSinger)";
        chiaki.description = "多语种（中文普通话/粤语/日语/英语等）高质量开源 DiffSinger 声库，内置 Apache-2.0 声码器。";
        chiaki.preset = true;
        list.add(chiaki);

        VoicebankInfo qixuan = new VoicebankInfo();
        qixuan.id = "qixuan-diffsinger";
        qixuan.name = "绮萱 Qixuan";
        qixuan.languages = Collections.singletonList("mandarin");
        qixuan.approxSizeMb = 401;
        qixuan.homepage = "https://github.com/yqzhishen/qixuan-diffsinger";
        qixuan.downloadUrl = "https://github.com/yqzhishen/qixuan-diffsinger/releases/download/v2.7.0/Qixuan_v2.7.0_DiffSinger_OpenUtau.zip";
        qixuan.license = "OpenVPI DiffSinger · 免费使用需署名 绮萱 Qixuan";
        qixuan.attribution = "Vocals: 绮萱 Qixuan (DiffSinger)";
        qixuan.description = "轻量化中文普通话清亮女声 DiffSinger 声库，适合流行与国风清唱试听。";
        qixuan.preset = true;
        list.add(qixuan);

        return list;
    }

    public static VoicebankInfo findPreset(String presetId) {
        if (presetId == null) return null;
        String want = presetId.trim();
        for (VoicebankInfo p : presetVoicebanks()) {
            if (p.id.equals(want)) return p.copy();
        }
        return null;
    }

    public static String sanitizeVoicebankId(String raw) {
        String s = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_') {
                sb.append(ch);
            } else if (ch == ' ' || ch == '.') {
                sb.append('-');
            }
        }
        String res = sb.toString().replaceAll("^[-_]+|[-_]+$", "");
        if (res.isEmpty()) {
            res = "custom-" + (System.currentTimeMillis() / 1000L);
        }
        if (res.length() > 48) {
            res = res.substring(0, 48);
        }
        return res;
    }

    public static String nowIsoUtc() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> loadYamlSafe(File file) {
        Map<String, Object> fallback = new LinkedHashMap<>();
        if (file == null || !file.isFile()) return fallback;
        String text;
        try {
            text = readUtf8File(file, 8 * 1024 * 1024);
        } catch (IOException ex) {
            return fallback;
        }
        try {
            LoaderOptions opts = new LoaderOptions();
            opts.setCodePointLimit(16 * 1024 * 1024);
            opts.setMaxAliasesForCollections(200);
            Yaml yaml = new Yaml(new SafeConstructor(opts));
            Object loaded = yaml.load(text);
            if (loaded instanceof Map) {
                Map<String, Object> res = new LinkedHashMap<>();
                for (Map.Entry<?, ?> e : ((Map<?, ?>) loaded).entrySet()) {
                    if (e.getKey() != null) {
                        res.put(String.valueOf(e.getKey()), e.getValue());
                    }
                }
                return res;
            }
        } catch (Exception ignored) {
            // Fall through to simple key: value parser
        }
        for (String rawLine : text.split("\\r?\\n")) {
            int hash = rawLine.indexOf('#');
            String line = (hash >= 0 ? rawLine.substring(0, hash) : rawLine).trim();
            int colon = line.indexOf(':');
            if (colon <= 0) continue;
            String k = line.substring(0, colon).trim();
            String v = line.substring(colon + 1).trim();
            if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
                if (v.length() >= 2) v = v.substring(1, v.length() - 1);
            }
            if ("true".equalsIgnoreCase(v) || "false".equalsIgnoreCase(v)) {
                fallback.put(k, Boolean.parseBoolean(v));
            } else if (v.matches("-?\\d+")) {
                try {
                    fallback.put(k, Long.parseLong(v));
                } catch (NumberFormatException e) {
                    fallback.put(k, v);
                }
            } else if (v.matches("-?\\d+\\.\\d+")) {
                try {
                    fallback.put(k, Double.parseDouble(v));
                } catch (NumberFormatException e) {
                    fallback.put(k, v);
                }
            } else {
                fallback.put(k, v);
            }
        }
        return fallback;
    }

    public static String readUtf8File(File f, int maxBytes) throws IOException {
        try (InputStream is = new BufferedInputStream(new FileInputStream(f))) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = is.read(buf)) >= 0) {
                if (total + n > maxBytes) {
                    bos.write(buf, 0, Math.max(0, maxBytes - total));
                    break;
                }
                bos.write(buf, 0, n);
                total += n;
            }
            return bos.toString("UTF-8");
        }
    }

    public static byte[] readAllBytes(File f, int maxBytes) throws IOException {
        try (InputStream is = new BufferedInputStream(new FileInputStream(f))) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = is.read(buf)) >= 0) {
                total += n;
                if (total > maxBytes) {
                    throw new IOException("file exceeds limit: " + f.getName());
                }
                bos.write(buf, 0, n);
            }
            return bos.toByteArray();
        }
    }

    private static boolean isNonAcousticOnnx(String relLow) {
        String[] kws = {"vocoder", "hifigan", "nsf", "dur", "pitch", "variance", "linguistic", "f0", "spk"};
        for (String kw : kws) {
            if (relLow.contains(kw)) return true;
        }
        return false;
    }

    private static void collectFiles(File dir, List<File> out) {
        File[] children = dir.listFiles();
        if (children == null) return;
        Arrays.sort(children, Comparator.comparing(File::getName));
        for (File f : children) {
            if (f.isDirectory()) {
                collectFiles(f, out);
            } else if (f.isFile()) {
                out.add(f);
            }
        }
    }

    private static String relLower(File base, File target) {
        String b = base.getAbsolutePath();
        String t = target.getAbsolutePath();
        String rel = t.startsWith(b) ? t.substring(b.length()) : target.getName();
        rel = rel.replace('\\', '/');
        while (rel.startsWith("/")) rel = rel.substring(1);
        return rel.toLowerCase(Locale.ROOT);
    }

    private static String strVal(Map<String, Object> map, String key) {
        Object v = map.get(key);
        return v == null ? "" : String.valueOf(v).trim();
    }

    private static int intVal(Map<String, Object> map, String key, int def) {
        Object v = map.get(key);
        if (v instanceof Number) return ((Number) v).intValue();
        if (v != null) {
            try {
                return (int) Math.round(Double.parseDouble(String.valueOf(v).trim()));
            } catch (Exception ignored) {
            }
        }
        return def;
    }

    private static float floatVal(Map<String, Object> map, String key, float def) {
        Object v = map.get(key);
        if (v instanceof Number) return ((Number) v).floatValue();
        if (v != null) {
            try {
                return Float.parseFloat(String.valueOf(v).trim());
            } catch (Exception ignored) {
            }
        }
        return def;
    }

    private static File findVoicebankRoot(File base, List<File> allFiles) {
        File rootCfg = new File(base, "dsconfig.yaml");
        if (rootCfg.isFile()) {
            Map<String, Object> cfg = loadYamlSafe(rootCfg);
            if (!strVal(cfg, "acoustic").isEmpty() || new File(base, "acoustic.onnx").isFile()) {
                return base;
            }
        }
        List<File> allCfgs = new ArrayList<>();
        for (File f : allFiles) {
            if ("dsconfig.yaml".equalsIgnoreCase(f.getName())) {
                allCfgs.add(f);
            }
        }
        for (File p : allCfgs) {
            Map<String, Object> cfg = loadYamlSafe(p);
            if (!strVal(cfg, "acoustic").isEmpty()) {
                return p.getParentFile();
            }
        }
        for (File p : allCfgs) {
            String par = p.getParentFile().getAbsolutePath().replace('\\', '/').toLowerCase(Locale.ROOT);
            if (par.contains("dsmain")) {
                return p.getParentFile();
            }
        }
        if (!allCfgs.isEmpty()) {
            return allCfgs.get(0).getParentFile();
        }
        for (File f : allFiles) {
            String n = f.getName().toLowerCase(Locale.ROOT);
            if (n.contains("acoustic") && n.endsWith(".onnx")) {
                return f.getParentFile();
            }
        }
        return base;
    }

    public static InspectResult inspectVoicebank(File vbDir) {
        InspectResult res = new InspectResult();
        res.baseDir = vbDir;
        List<File> allFiles = new ArrayList<>();
        if (vbDir != null && vbDir.isDirectory()) {
            collectFiles(vbDir, allFiles);
        }
        long totalSize = 0;
        for (File f : allFiles) totalSize += f.length();
        res.sizeBytes = totalSize;

        File root = findVoicebankRoot(vbDir, allFiles);
        res.root = root;
        File cfgFile = new File(root, "dsconfig.yaml");
        res.hasConfig = cfgFile.isFile();
        Map<String, Object> cfg = loadYamlSafe(cfgFile);

        // 1. Acoustic ONNX
        String acousticRel = strVal(cfg, "acoustic");
        if (acousticRel.isEmpty()) acousticRel = "acoustic.onnx";
        File candAc = new File(root, acousticRel);
        if (candAc.isFile()) {
            res.acousticPath = candAc;
        }
        if (res.acousticPath == null) {
            for (File f : allFiles) {
                String n = f.getName().toLowerCase(Locale.ROOT);
                String rl = relLower(vbDir, f);
                if (n.endsWith(".onnx") && n.contains("acoustic") && !isNonAcousticOnnx(rl)) {
                    res.acousticPath = f;
                    break;
                }
            }
        }
        if (res.acousticPath == null) {
            for (File f : allFiles) {
                String rl = relLower(vbDir, f);
                if (rl.endsWith(".onnx") && !isNonAcousticOnnx(rl)) {
                    res.acousticPath = f;
                    break;
                }
            }
        }

        // 2. Vocoder ONNX & vocoder.yaml mel_base
        String vocMelBase = "";
        for (File f : allFiles) {
            if ("vocoder.yaml".equalsIgnoreCase(f.getName())) {
                Map<String, Object> vcfg = loadYamlSafe(f);
                String mb = strVal(vcfg, "mel_base").toLowerCase(Locale.ROOT);
                if ("e".equals(mb) || "10".equals(mb)) vocMelBase = mb;
                String mrel = strVal(vcfg, "model");
                if (!mrel.isEmpty()) {
                    File mf = new File(f.getParentFile(), mrel);
                    if (mf.isFile()) {
                        res.vocoderPath = mf;
                        break;
                    }
                }
            }
        }
        if (res.vocoderPath == null) {
            String vocCfgStr = strVal(cfg, "vocoder");
            File rootParent = root.getParentFile() != null ? root.getParentFile() : root;
            File[] directCands = new File[]{
                !vocCfgStr.isEmpty() ? new File(root, vocCfgStr) : null,
                !vocCfgStr.isEmpty() ? new File(rootParent, vocCfgStr) : null,
                new File(root, "vocoder/model.onnx"),
                new File(root, "dsvocoder/model.onnx"),
                new File(rootParent, "dsvocoder/model.onnx"),
                new File(rootParent, "vocoder/model.onnx"),
                new File(root, "vocoder.onnx"),
                new File(root, "nsf_hifigan.onnx"),
            };
            for (File c : directCands) {
                if (c != null && c.isFile()) {
                    res.vocoderPath = c;
                    break;
                }
            }
        }
        if (res.vocoderPath == null) {
            for (File f : allFiles) {
                String rl = relLower(vbDir, f);
                if (rl.endsWith(".onnx") && (rl.contains("vocoder") || rl.contains("hifigan") || rl.contains("nsf"))) {
                    res.vocoderPath = f;
                    break;
                }
            }
        }

        // 3. Phonemes & languages
        String phCfg = strVal(cfg, "phonemes");
        File[] phCands = new File[]{
            !phCfg.isEmpty() ? new File(root, phCfg) : null,
            new File(root, "phonemes.json"),
            new File(root, "phonemes.txt"),
            new File(vbDir, "phonemes.json"),
            new File(vbDir, "phonemes.txt"),
        };
        for (File c : phCands) {
            if (c != null && c.isFile()) {
                res.phonemesPath = c;
                break;
            }
        }
        if (res.phonemesPath == null) {
            for (File f : allFiles) {
                String n = f.getName().toLowerCase(Locale.ROOT);
                if (n.equals("phonemes.json") || n.equals("phonemes.txt")) {
                    res.phonemesPath = f;
                    break;
                }
            }
        }

        String langCfg = strVal(cfg, "languages");
        File[] langCands = new File[]{
            !langCfg.isEmpty() ? new File(root, langCfg) : null,
            new File(root, "languages.json"),
            new File(vbDir, "languages.json"),
        };
        for (File c : langCands) {
            if (c != null && c.isFile()) {
                res.languagesPath = c;
                break;
            }
        }
        if (res.languagesPath == null) {
            for (File f : allFiles) {
                String n = f.getName().toLowerCase(Locale.ROOT);
                if (n.contains("languages") && n.endsWith(".json")) {
                    res.languagesPath = f;
                    break;
                }
            }
        }

        res.sampleRate = intVal(cfg, "sample_rate", 44100);
        res.hopSize = intVal(cfg, "hop_size", 512);
        String acMel = strVal(cfg, "mel_base").toLowerCase(Locale.ROOT);
        if (!"e".equals(acMel) && !"10".equals(acMel)) acMel = "e";
        res.acousticMelBase = acMel;
        res.vocoderMelBase = vocMelBase.isEmpty() ? acMel : vocMelBase;
        res.maxDepth = floatVal(cfg, "max_depth", 1.0f);

        boolean hasAc = res.acousticPath != null && res.acousticPath.isFile();
        boolean hasVoc = res.vocoderPath != null && res.vocoderPath.isFile();
        res.ready = hasAc && hasVoc;
        if (!hasAc && !hasVoc) {
            res.missingReason = "缺少 acoustic.onnx 与 vocoder ONNX 模型";
        } else if (!hasAc) {
            res.missingReason = "缺少 acoustic.onnx 声学模型";
        } else if (!hasVoc) {
            res.missingReason = "缺少 NSF-HiFiGAN vocoder ONNX 模型";
        }
        return res;
    }

    public static String parseCharacterName(File dir) {
        List<File> files = new ArrayList<>();
        collectFiles(dir, files);
        for (File f : files) {
            if ("character.txt".equalsIgnoreCase(f.getName())) {
                try {
                    String txt = readUtf8File(f, 65536);
                    for (String line : txt.split("\\r?\\n")) {
                        String t = line.trim();
                        if (t.toLowerCase(Locale.ROOT).startsWith("name=")) {
                            String val = t.substring(5).trim();
                            if (!val.isEmpty()) return val;
                        }
                    }
                } catch (IOException ignored) {
                }
            }
        }
        return "";
    }

    public static void writeVoicebankMeta(File dir, VoicebankInfo info) throws IOException {
        JSONObject meta = new JSONObject();
        try {
            meta.put("id", info.id);
            meta.put("name", info.name);
            JSONArray la = new JSONArray();
            for (String l : info.languages) la.put(l);
            meta.put("languages", la);
            if (info.homepage != null) meta.put("homepage", info.homepage);
            if (info.license != null) meta.put("license", info.license);
            if (info.attribution != null) meta.put("attribution", info.attribution);
            if (info.description != null) meta.put("description", info.description);
            meta.put("installedAt", info.installedAt != null && !info.installedAt.isEmpty() ? info.installedAt : nowIsoUtc());
        } catch (Exception ignored) {
        }
        File out = new File(dir, ".tymp-vb.json");
        try (FileOutputStream fos = new FileOutputStream(out)) {
            fos.write(meta.toString(2).getBytes(StandardCharsets.UTF_8));
        } catch (Exception ex) {
            throw new IOException("failed writing voicebank metadata", ex);
        }
    }

    public static List<VoicebankInfo> listVoicebanks(File vbRoot) {
        Map<String, VoicebankInfo> byId = new LinkedHashMap<>();
        for (VoicebankInfo p : presetVoicebanks()) {
            byId.put(p.id, p);
        }
        if (vbRoot != null && vbRoot.isDirectory()) {
            File[] entries = vbRoot.listFiles();
            if (entries != null) {
                Arrays.sort(entries, Comparator.comparing(File::getName));
                for (File e : entries) {
                    if (!e.isDirectory() || e.getName().startsWith(".")) continue;
                    String id = e.getName();
                    InspectResult ins = inspectVoicebank(e);
                    JSONObject meta = null;
                    File metaFile = new File(e, ".tymp-vb.json");
                    if (metaFile.isFile()) {
                        try {
                            meta = new JSONObject(readUtf8File(metaFile, 256 * 1024));
                        } catch (Exception ignored) {
                        }
                    }
                    VoicebankInfo cur = byId.get(id);
                    if (cur != null) {
                        cur.installed = true;
                        cur.ready = ins.ready;
                        cur.installDir = e.getAbsolutePath();
                        cur.sizeBytes = ins.sizeBytes;
                        cur.sampleRate = ins.sampleRate;
                        cur.missingReason = ins.missingReason;
                        if (meta != null) cur.installedAt = meta.optString("installedAt", "");
                    } else {
                        VoicebankInfo vb = new VoicebankInfo();
                        vb.id = id;
                        String name = meta != null ? meta.optString("name", "").trim() : "";
                        if (name.isEmpty()) name = parseCharacterName(e);
                        if (name.isEmpty()) name = id;
                        vb.name = name;
                        if (meta != null && meta.optJSONArray("languages") != null) {
                            JSONArray la = meta.optJSONArray("languages");
                            for (int i = 0; i < la.length(); i++) {
                                String s = la.optString(i, "").trim();
                                if (!s.isEmpty()) vb.languages.add(s);
                            }
                        }
                        if (vb.languages.isEmpty()) vb.languages.add("mandarin");
                        vb.homepage = meta != null ? meta.optString("homepage", "") : "";
                        vb.license = meta != null ? meta.optString("license", "用户本地导入的 OpenUtau DiffSinger 声库") : "用户本地导入的 OpenUtau DiffSinger 声库";
                        String attr = meta != null ? meta.optString("attribution", "").trim() : "";
                        vb.attribution = attr.isEmpty() ? ("Vocals: " + name + " (DiffSinger)") : attr;
                        vb.description = meta != null ? meta.optString("description", "") : "";
                        vb.preset = false;
                        vb.installed = true;
                        vb.ready = ins.ready;
                        vb.installDir = e.getAbsolutePath();
                        vb.installedAt = meta != null ? meta.optString("installedAt", "") : "";
                        vb.sizeBytes = ins.sizeBytes;
                        vb.sampleRate = ins.sampleRate;
                        vb.missingReason = ins.missingReason;
                        byId.put(id, vb);
                    }
                }
            }
        }
        List<VoicebankInfo> out = new ArrayList<>(byId.values());
        out.sort((a, b) -> {
            if (a.preset != b.preset) return a.preset ? -1 : 1;
            if (a.installed != b.installed) return a.installed ? -1 : 1;
            return a.id.compareTo(b.id);
        });
        return out;
    }

    public static long getFreeStorageBytes(File dir) {
        try {
            File target = dir;
            while (target != null && !target.exists()) target = target.getParentFile();
            if (target == null) return -1L;
            StatFs sf = new StatFs(target.getAbsolutePath());
            if (sf.getTotalBytes() <= 0L) return -1L;
            return sf.getAvailableBytes();
        } catch (Throwable ignored) {
            return -1L;
        }
    }

    public static boolean isAllowedDownloadUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URI u = new URI(rawUrl.trim());
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            if (host.isEmpty()) return false;
            if ("https".equals(scheme)) return true;
            if ("http".equals(scheme)) {
                if ("localhost".equals(host) || "127.0.0.1".equals(host) || "10.0.2.2".equals(host) || "154.8.155.71".equals(host)) {
                    return true;
                }
                // Allow local LAN HTTP downloads if user hosts a voicebank zip on their own PC
                try {
                    InetAddress addr = InetAddress.getByName(host);
                    return addr.isSiteLocalAddress() || addr.isLoopbackAddress();
                } catch (Exception ignored) {
                    return false;
                }
            }
            return false;
        } catch (Exception ex) {
            return false;
        }
    }

    /**
     * Downloads a voicebank ZIP from candidate URLs (primary + mirrors) to outFile,
     * explicitly handling HTTP 301/302/303/307/308 redirects and validating ZIP magic bytes.
     */
    public static void downloadZipWithFallback(
        List<String> urls,
        File outFile,
        ProgressCallback cb,
        AtomicBoolean cancelFlag,
        AtomicReference<HttpURLConnection> activeConnRef
    ) throws IOException {
        if (urls == null || urls.isEmpty()) {
            throw new IOException("缺少声库下载地址");
        }
        IOException lastErr = null;
        for (int ui = 0; ui < urls.size(); ui++) {
            String urlStr = urls.get(ui);
            if (cancelFlag != null && cancelFlag.get()) {
                throw new IOException("ERR_CANCELLED: 用户已取消下载");
            }
            if (!isAllowedDownloadUrl(urlStr)) {
                lastErr = new IOException("不允许的下载地址（仅支持 HTTPS 或局域网地址）: " + urlStr);
                continue;
            }
            try {
                if (cb != null) {
                    String hostHint = urlStr;
                    try { hostHint = new URI(urlStr).getHost(); } catch (Exception ignored) {}
                    cb.onProgress("downloading", 0, 0, 0,
                        ui == 0 ? ("正在连接 " + hostHint + "…") : ("主源不可达，正在切换镜像 " + hostHint + "…"));
                }
                downloadSingleUrl(urlStr, outFile, cb, cancelFlag, activeConnRef);
                return;
            } catch (IOException ex) {
                if (cancelFlag != null && cancelFlag.get()) {
                    throw new IOException("ERR_CANCELLED: 用户已取消下载");
                }
                lastErr = ex;
                if (outFile.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    outFile.delete();
                }
            }
        }
        throw lastErr != null ? lastErr : new IOException("声库下载失败");
    }

    private static void downloadSingleUrl(
        String initialUrl,
        File outFile,
        ProgressCallback cb,
        AtomicBoolean cancelFlag,
        AtomicReference<HttpURLConnection> activeConnRef
    ) throws IOException {
        String current = initialUrl;
        boolean startedHttps = current.toLowerCase(Locale.ROOT).startsWith("https://");
        HttpURLConnection conn = null;
        try {
            for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
                if (cancelFlag != null && cancelFlag.get()) {
                    throw new IOException("ERR_CANCELLED: 用户已取消下载");
                }
                URL u = new URL(current);
                HttpURLConnection c = (HttpURLConnection) u.openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(CONNECT_TIMEOUT_MS);
                c.setReadTimeout(READ_TIMEOUT_MS);
                c.setRequestMethod("GET");
                c.setRequestProperty("User-Agent", "TympStudio-Android-SVS/1.5.4");
                c.setRequestProperty("Accept", "application/zip, application/octet-stream, */*");
                if (activeConnRef != null) activeConnRef.set(c);
                int code = c.getResponseCode();
                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String loc = c.getHeaderField("Location");
                    c.disconnect();
                    if (loc == null || loc.trim().isEmpty()) {
                        throw new IOException("重定向缺少 Location 头 (HTTP " + code + ")");
                    }
                    URI resolved = new URI(current).resolve(loc.trim());
                    String nextUrl = resolved.toString();
                    if (startedHttps && nextUrl.toLowerCase(Locale.ROOT).startsWith("http://")) {
                        throw new IOException("安全策略拦截：拒绝从 HTTPS 降级重定向到 HTTP");
                    }
                    current = nextUrl;
                    continue;
                }
                if (code != 200) {
                    c.disconnect();
                    throw new IOException("服务器返回 HTTP " + code);
                }
                conn = c;
                break;
            }
            if (conn == null) {
                throw new IOException("下载重定向次数超过上限");
            }

            long total = conn.getContentLengthLong();
            if (total > MAX_ZIP_EXTRACT_BYTES) {
                throw new IOException("声库压缩包超过 1.6 GiB 安全上限");
            }
            long freeBytes = getFreeStorageBytes(outFile.getParentFile());
            long needed = Math.max(MIN_FREE_STORAGE_BYTES, total > 0 ? total * 2L + 128L * 1024L * 1024L : MIN_FREE_STORAGE_BYTES);
            if (freeBytes >= 0 && freeBytes < needed) {
                throw new IOException(String.format(Locale.US,
                    "手机可用存储空间不足（剩余 %.0f MB，至少需要 %.0f MB）",
                    freeBytes / (1024.0 * 1024.0), needed / (1024.0 * 1024.0)));
            }

            if (outFile.getParentFile() != null) {
                //noinspection ResultOfMethodCallIgnored
                outFile.getParentFile().mkdirs();
            }
            long downloaded = 0;
            long lastReportMs = 0;
            byte[] header = new byte[4];
            int headerGot = 0;
            try (InputStream is = new BufferedInputStream(conn.getInputStream(), 65536);
                 FileOutputStream fos = new FileOutputStream(outFile)) {
                byte[] buf = new byte[65536];
                int n;
                while ((n = is.read(buf)) >= 0) {
                    if (cancelFlag != null && cancelFlag.get()) {
                        throw new IOException("ERR_CANCELLED: 用户已取消下载");
                    }
                    if (n == 0) continue;
                    if (headerGot < 4) {
                        int take = Math.min(4 - headerGot, n);
                        System.arraycopy(buf, 0, header, headerGot, take);
                        headerGot += take;
                        if (headerGot == 4) {
                            boolean isZip = header[0] == 'P' && header[1] == 'K'
                                && (header[2] == 3 || header[2] == 5) && (header[3] == 4 || header[3] == 6);
                            if (!isZip) {
                                throw new IOException("下载内容不是有效的 .zip 声库文件（可能是网页拦截或错误页）");
                            }
                        }
                    }
                    downloaded += n;
                    if (downloaded > MAX_ZIP_EXTRACT_BYTES) {
                        throw new IOException("下载体积超过 1.6 GiB 安全上限");
                    }
                    fos.write(buf, 0, n);
                    long now = System.currentTimeMillis();
                    if (cb != null && (now - lastReportMs >= 200 || (total > 0 && downloaded >= total))) {
                        lastReportMs = now;
                        int pct = total > 0 ? (int) Math.min(82L, (downloaded * 82L) / total) : 10;
                        String msg = total > 0
                            ? String.format(Locale.US, "已下载 %.1f / %.1f MB", downloaded / (1024.0 * 1024.0), total / (1024.0 * 1024.0))
                            : String.format(Locale.US, "已下载 %.1f MB", downloaded / (1024.0 * 1024.0));
                        cb.onProgress("downloading", pct, downloaded, total, msg);
                    }
                }
            }
            if (downloaded < 22) {
                throw new IOException("下载的声库压缩包不完整（体积过小）");
            }
        } catch (IOException ex) {
            throw ex;
        } catch (Exception ex) {
            throw new IOException("下载异常: " + ex.getMessage(), ex);
        } finally {
            if (activeConnRef != null) activeConnRef.set(null);
            if (conn != null) conn.disconnect();
        }
    }

    private static ZipFile openZipWithCharsetFallback(File zipFile) throws IOException {
        Charset[] charsets = new Charset[]{
            StandardCharsets.UTF_8,
            Charset.forName("GB18030"),
            Charset.forName("Shift_JIS"),
            StandardCharsets.ISO_8859_1,
        };
        IOException lastIo = null;
        RuntimeException lastRt = null;
        for (Charset cs : charsets) {
            ZipFile zf = null;
            try {
                zf = new ZipFile(zipFile, cs);
                // Probe entry iteration so charset decode errors surface immediately
                Enumeration<? extends ZipEntry> en = zf.entries();
                while (en.hasMoreElements()) {
                    en.nextElement().getName();
                }
                return zf;
            } catch (IllegalArgumentException ex) {
                lastRt = ex;
                if (zf != null) {
                    try { zf.close(); } catch (IOException ignored) {}
                }
            } catch (java.util.zip.ZipException ex) {
                // Java 17+/ART throws ZipException ("invalid CEN header (bad entry name)") for non-UTF8 entries
                lastIo = ex;
                if (zf != null) {
                    try { zf.close(); } catch (IOException ignored) {}
                }
            } catch (IOException ex) {
                if (zf != null) {
                    try { zf.close(); } catch (IOException ignored) {}
                }
                throw ex;
            }
        }
        if (lastIo != null) throw lastIo;
        throw new IOException("无法识别压缩包文件名编码: " + (lastRt != null ? lastRt.getMessage() : ""));
    }

    /**
     * Safely extracts a DiffSinger voicebank .zip into dstDir using an isolated staging directory
     * and atomic swap, enforcing Zip-Slip canonical path containment and 1.6 GiB / 8192-file limits.
     */
    public static void extractZipSafe(
        File zipPath,
        File dstDir,
        ProgressCallback cb,
        AtomicBoolean cancelFlag
    ) throws IOException {
        File parentDir = dstDir.getAbsoluteFile().getParentFile();
        if (parentDir == null) throw new IOException("无效的目标目录");
        if (!parentDir.exists() && !parentDir.mkdirs()) {
            throw new IOException("无法创建声库目录: " + parentDir);
        }

        long freeBytes = getFreeStorageBytes(parentDir);
        long needed = Math.max(256L * 1024L * 1024L, zipPath.length() + 128L * 1024L * 1024L);
        if (freeBytes >= 0 && freeBytes < needed) {
            throw new IOException(String.format(Locale.US,
                "手机剩余空间不足，无法解压声库（剩余 %.0f MB，至少需要 %.0f MB）",
                freeBytes / (1024.0 * 1024.0), needed / (1024.0 * 1024.0)));
        }

        File stageDir = new File(parentDir, ".staging-vb-" + System.nanoTime());
        if (!stageDir.mkdirs()) {
            throw new IOException("无法创建解压暂存目录");
        }
        boolean cleanupStage = true;
        try {
            String canonicalStage = stageDir.getCanonicalPath();
            String stagePrefix = canonicalStage.endsWith(File.separator) ? canonicalStage : (canonicalStage + File.separator);

            try (ZipFile zf = openZipWithCharsetFallback(zipPath)) {
                int entryCount = zf.size();
                if (entryCount > MAX_ZIP_FILES) {
                    throw new IOException("声库压缩包内文件过多（>" + MAX_ZIP_FILES + "）");
                }
                long totalWritten = 0;
                int processed = 0;
                long lastReportMs = 0;
                byte[] buf = new byte[65536];
                Enumeration<? extends ZipEntry> entries = zf.entries();
                while (entries.hasMoreElements()) {
                    if (cancelFlag != null && cancelFlag.get()) {
                        throw new IOException("ERR_CANCELLED: 用户已取消解压");
                    }
                    ZipEntry ze = entries.nextElement();
                    processed++;
                    String rawName = ze.getName().replace('\\', '/');
                    if (rawName.isEmpty() || rawName.startsWith("/") || rawName.contains("..")) {
                        throw new IOException("检测到非法压缩包路径（zip-slip 防护拦截）: " + ze.getName());
                    }
                    File target = new File(stageDir, rawName);
                    String canonicalTarget = target.getCanonicalPath();
                    if (!canonicalTarget.equals(canonicalStage) && !canonicalTarget.startsWith(stagePrefix)) {
                        throw new IOException("检测到压缩包路径越界: " + ze.getName());
                    }
                    if (ze.isDirectory()) {
                        if (!target.exists() && !target.mkdirs()) {
                            throw new IOException("无法创建子目录: " + rawName);
                        }
                        continue;
                    }
                    File tp = target.getParentFile();
                    if (tp != null && !tp.exists() && !tp.mkdirs()) {
                        throw new IOException("无法创建父目录: " + rawName);
                    }
                    try (InputStream is = zf.getInputStream(ze);
                         FileOutputStream fos = new FileOutputStream(target)) {
                        int n;
                        while ((n = is.read(buf)) >= 0) {
                            if (cancelFlag != null && cancelFlag.get()) {
                                throw new IOException("ERR_CANCELLED: 用户已取消解压");
                            }
                            if (n == 0) continue;
                            totalWritten += n;
                            if (totalWritten > MAX_ZIP_EXTRACT_BYTES) {
                                throw new IOException("声库解压体积超过 1.6 GiB 安全上限");
                            }
                            fos.write(buf, 0, n);
                        }
                    }
                    long now = System.currentTimeMillis();
                    if (cb != null && (now - lastReportMs >= 180 || processed == entryCount)) {
                        lastReportMs = now;
                        int pct = 84 + (entryCount > 0 ? (processed * 15) / entryCount : 10);
                        cb.onProgress("extracting", Math.min(99, pct), totalWritten, totalWritten,
                            String.format(Locale.US, "正在解压声库 (%d/%d)…", processed, entryCount));
                    }
                }
            }

            // Atomic swap staging -> dstDir
            File backupDir = null;
            if (dstDir.exists()) {
                backupDir = new File(parentDir, ".old-vb-" + System.nanoTime());
                if (!dstDir.renameTo(backupDir)) {
                    throw new IOException("无法替换已有声库目录");
                }
            }
            if (!stageDir.renameTo(dstDir)) {
                if (backupDir != null) {
                    //noinspection ResultOfMethodCallIgnored
                    backupDir.renameTo(dstDir);
                }
                throw new IOException("无法提交已解压的声库目录");
            }
            cleanupStage = false;
            if (backupDir != null) {
                deleteRecursive(backupDir);
            }
        } finally {
            if (cleanupStage) {
                deleteRecursive(stageDir);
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
