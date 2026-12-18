package studio.tymp.mobile.svs;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * 1:1 Java port of svs_worker/tymp_svs_worker.py phonemization, dictionary lookup,
 * compact binary Hanzi->Pinyin table (U+4E00..U+9FFF), Pillar 2c ruby overrides,
 * and multi-phoneme duration allocation.
 */
public final class SvsPhonemizer {
    private static final int CJK_START = 0x4E00;
    private static final int CJK_END = 0xA000;
    private static final int CJK_COUNT = CJK_END - CJK_START;

    private static final String[] PINYIN_INITIALS = {
        "zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l",
        "g", "k", "h", "j", "q", "x", "r", "z", "c", "s", "y", "w"
    };

    private static final Map<String, List<String>> LANG_PREFIX_MAP = new HashMap<>();
    static {
        LANG_PREFIX_MAP.put("mandarin", Arrays.asList("zh", "cmn", "mandarin"));
        LANG_PREFIX_MAP.put("zh", Arrays.asList("zh", "cmn", "mandarin"));
        LANG_PREFIX_MAP.put("cmn", Arrays.asList("zh", "cmn", "mandarin"));
        LANG_PREFIX_MAP.put("cantonese", Arrays.asList("yue", "cantonese", "zh"));
        LANG_PREFIX_MAP.put("yue", Arrays.asList("yue", "cantonese", "zh"));
        LANG_PREFIX_MAP.put("japanese", Arrays.asList("ja", "jp", "jpn"));
        LANG_PREFIX_MAP.put("ja", Arrays.asList("ja", "jp", "jpn"));
        LANG_PREFIX_MAP.put("jp", Arrays.asList("ja", "jp", "jpn"));
        LANG_PREFIX_MAP.put("english", Arrays.asList("en", "eng"));
        LANG_PREFIX_MAP.put("en", Arrays.asList("en", "eng"));
    }

    public static final class HanziTable {
        private final String[] syllables;
        private final int[] indices; // length CJK_COUNT

        private HanziTable(String[] syllables, int[] indices) {
            this.syllables = syllables;
            this.indices = indices;
        }

        public static HanziTable parse(InputStream is) throws IOException {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) >= 0) {
                bos.write(buf, 0, n);
            }
            return parseBytes(bos.toByteArray());
        }

        public static HanziTable parseBytes(byte[] raw) throws IOException {
            if (raw == null || raw.length < 10
                || raw[0] != 'T' || raw[1] != 'Y' || raw[2] != 'P' || raw[3] != 'Y') {
                throw new IOException("invalid hanzi_pinyin.bin header");
            }
            ByteBuffer bb = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN);
            int nSyl = bb.getShort(4) & 0xFFFF;
            int poolLen = bb.getInt(6);
            int idxBase = 10 + poolLen;
            if (poolLen < 0 || raw.length < idxBase + CJK_COUNT * 2) {
                throw new IOException("truncated hanzi_pinyin.bin payload");
            }
            String poolStr = new String(raw, 10, poolLen, StandardCharsets.UTF_8);
            String[] parts = poolStr.split("\0", -1);
            String[] syls = new String[nSyl];
            for (int i = 0; i < nSyl; i++) {
                syls[i] = i < parts.length ? parts[i] : "";
            }
            int[] idx = new int[CJK_COUNT];
            for (int i = 0; i < CJK_COUNT; i++) {
                idx[i] = bb.getShort(idxBase + i * 2) & 0xFFFF;
            }
            return new HanziTable(syls, idx);
        }

        public String lookupChar(char ch) {
            int cp = ch;
            if (cp < CJK_START || cp >= CJK_END) return "";
            int idx = indices[cp - CJK_START];
            if (idx >= 0 && idx < syllables.length) {
                return syllables[idx];
            }
            return "";
        }
    }

    public static final class PhoneResult {
        public final List<String> phones;
        public final String effectiveLang;

        public PhoneResult(List<String> phones, String effectiveLang) {
            this.phones = phones;
            this.effectiveLang = effectiveLang;
        }
    }

    private final Map<String, Integer> phonemeToId = new HashMap<>();
    private final Map<String, Integer> langToId = new HashMap<>();
    private final Map<String, List<String>> wordDict = new HashMap<>();
    private final HanziTable hanziTable;
    private float[] spkEmbedVec;

    public SvsPhonemizer(HanziTable hanziTable) {
        this.hanziTable = hanziTable;
    }

    public void loadVoicebankAssets(File root, File baseDir, Map<String, Object> dsConfig, SvsVoicebankRegistry.InspectResult meta) {
        loadPhonemes(meta.phonemesPath);
        loadLanguages(meta.languagesPath);
        loadDictionaries(baseDir);
        loadSpeakerEmbedding(root, baseDir, dsConfig);
    }

    public float[] getSpeakerEmbedding() {
        return spkEmbedVec;
    }

    public Map<String, Integer> getPhonemeToId() {
        return phonemeToId;
    }

    public Map<String, List<String>> getWordDict() {
        return wordDict;
    }

    private void loadPhonemes(File path) {
        if (path != null && path.isFile()) {
            try {
                String txt = SvsVoicebankRegistry.readUtf8File(path, 4 * 1024 * 1024);
                if (path.getName().toLowerCase(Locale.ROOT).endsWith(".json")) {
                    String trimmed = txt.trim();
                    if (trimmed.startsWith("{")) {
                        JSONObject obj = new JSONObject(trimmed);
                        Iterator<String> it = obj.keys();
                        while (it.hasNext()) {
                            String k = it.next();
                            Object v = obj.opt(k);
                            if (v instanceof Number) {
                                phonemeToId.put(k, ((Number) v).intValue());
                            }
                        }
                    } else if (trimmed.startsWith("[")) {
                        JSONArray arr = new JSONArray(trimmed);
                        for (int i = 0; i < arr.length(); i++) {
                            String k = arr.optString(i, "");
                            if (!k.isEmpty()) phonemeToId.put(k, i);
                        }
                    }
                } else {
                    String[] lines = txt.split("\\r?\\n");
                    for (int i = 0; i < lines.length; i++) {
                        String ph = lines[i].trim();
                        if (!ph.isEmpty()) phonemeToId.put(ph, i);
                    }
                }
            } catch (Exception ignored) {
            }
        }
        if (!phonemeToId.containsKey("SP")) phonemeToId.put("SP", 0);
        if (!phonemeToId.containsKey("AP")) phonemeToId.put("AP", phonemeToId.get("SP"));
    }

    private void loadLanguages(File path) {
        if (path == null || !path.isFile()) return;
        try {
            String txt = SvsVoicebankRegistry.readUtf8File(path, 1024 * 1024).trim();
            if (txt.startsWith("{")) {
                JSONObject obj = new JSONObject(txt);
                Iterator<String> it = obj.keys();
                while (it.hasNext()) {
                    String k = it.next();
                    Object v = obj.opt(k);
                    if (v instanceof Number) {
                        langToId.put(k.toLowerCase(Locale.ROOT), ((Number) v).intValue());
                    }
                }
            } else if (txt.startsWith("[")) {
                JSONArray arr = new JSONArray(txt);
                for (int i = 0; i < arr.length(); i++) {
                    String k = arr.optString(i, "").toLowerCase(Locale.ROOT);
                    if (!k.isEmpty()) langToId.put(k, i);
                }
            }
        } catch (Exception ignored) {
        }
    }

    private void collectFiles(File dir, List<File> out) {
        File[] kids = dir.listFiles();
        if (kids == null) return;
        Arrays.sort(kids, Comparator.comparing(File::getName));
        for (File f : kids) {
            if (f.isDirectory()) collectFiles(f, out);
            else if (f.isFile()) out.add(f);
        }
    }

    @SuppressWarnings("unchecked")
    private void loadDictionaries(File baseDir) {
        if (baseDir == null || !baseDir.isDirectory()) return;
        List<File> all = new ArrayList<>();
        collectFiles(baseDir, all);

        // 1. OpenUtau dsdict*.yaml / *.yml
        for (File f : all) {
            String nm = f.getName().toLowerCase(Locale.ROOT);
            if (!nm.contains("dsdict") || (!nm.endsWith(".yaml") && !nm.endsWith(".yml"))) continue;
            try {
                Map<String, Object> data = SvsVoicebankRegistry.loadYamlSafe(f);
                Object entriesObj = data.get("entries");
                if (entriesObj instanceof List) {
                    for (Object item : (List<?>) entriesObj) {
                        if (!(item instanceof Map)) continue;
                        Map<?, ?> ent = (Map<?, ?>) item;
                        Object gObj = ent.get("grapheme");
                        String w = gObj == null ? "" : String.valueOf(gObj).trim().toLowerCase(Locale.ROOT);
                        Object phObj = ent.get("phonemes");
                        List<String> phs = new ArrayList<>();
                        if (phObj instanceof String) {
                            for (String tok : ((String) phObj).trim().split("\\s+")) {
                                if (!tok.isEmpty()) phs.add(tok);
                            }
                        } else if (phObj instanceof List) {
                            for (Object x : (List<?>) phObj) {
                                String s = x == null ? "" : String.valueOf(x).trim();
                                if (!s.isEmpty()) phs.add(s);
                            }
                        }
                        if (!w.isEmpty() && !phs.isEmpty() && !wordDict.containsKey(w)) {
                            wordDict.put(w, phs);
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }

        // 2. Classic dictionary .txt files
        for (File f : all) {
            String nm = f.getName().toLowerCase(Locale.ROOT);
            String par = f.getParentFile() != null ? f.getParentFile().getAbsolutePath().toLowerCase(Locale.ROOT) : "";
            if (!nm.endsWith(".txt") || (!nm.contains("dict") && !par.contains("dictionary"))) continue;
            try {
                String txt = SvsVoicebankRegistry.readUtf8File(f, 8 * 1024 * 1024);
                for (String raw : txt.split("\\r?\\n")) {
                    String line = raw.trim();
                    if (line.isEmpty() || line.startsWith("#")) continue;
                    String[] parts = line.contains("\t") ? line.split("\t", 2) : line.split("\\s+", 2);
                    if (parts.length < 2) continue;
                    String word = parts[0].trim().toLowerCase(Locale.ROOT);
                    String[] phArr = parts[1].trim().split("\\s+");
                    List<String> phs = new ArrayList<>();
                    for (String tok : phArr) {
                        if (!tok.isEmpty()) phs.add(tok);
                    }
                    if (!word.isEmpty() && !phs.isEmpty() && !wordDict.containsKey(word)) {
                        wordDict.put(word, phs);
                    }
                }
            } catch (Exception ignored) {
            }
        }
    }

    private void loadSpeakerEmbedding(File root, File baseDir, Map<String, Object> dsConfig) {
        List<File> cands = new ArrayList<>();
        Object spObj = dsConfig.get("speakers");
        if (spObj instanceof List) {
            for (Object sp : (List<?>) spObj) {
                String name = sp == null ? "" : String.valueOf(sp).trim();
                if (name.isEmpty()) continue;
                cands.add(new File(root, name + ".emb"));
                cands.add(new File(root, name));
                cands.add(new File(baseDir, name + ".emb"));
            }
        }
        List<File> all = new ArrayList<>();
        collectFiles(baseDir, all);
        for (File f : all) {
            if (f.getName().toLowerCase(Locale.ROOT).endsWith(".emb")) {
                cands.add(f);
            }
        }
        for (File p : cands) {
            if (p != null && p.isFile()) {
                try {
                    byte[] raw = SvsVoicebankRegistry.readAllBytes(p, 1024 * 1024);
                    if (raw.length >= 16 && raw.length % 4 == 0) {
                        int dim = raw.length / 4;
                        float[] vec = new float[dim];
                        ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().get(vec);
                        this.spkEmbedVec = vec;
                        return;
                    }
                } catch (Exception ignored) {
                }
            }
        }
    }

    public static String normalizePinyinSyllable(String raw) {
        if (raw == null) return "";
        StringBuilder sb = new StringBuilder();
        String low = raw.trim().toLowerCase(Locale.ROOT);
        for (int i = 0; i < low.length(); i++) {
            char c = low.charAt(i);
            switch (c) {
                case 'ā': case 'á': case 'ǎ': case 'à': c = 'a'; break;
                case 'ē': case 'é': case 'ě': case 'è': c = 'e'; break;
                case 'ī': case 'í': case 'ǐ': case 'ì': c = 'i'; break;
                case 'ō': case 'ó': case 'ǒ': case 'ò': c = 'o'; break;
                case 'ū': case 'ú': case 'ǔ': case 'ù': c = 'u'; break;
                case 'ǖ': case 'ǘ': case 'ǚ': case 'ǜ': case 'ü': c = 'v'; break;
                default: break;
            }
            if ((c >= 'a' && c <= 'z') || c == 'v') {
                sb.append(c);
            }
        }
        return sb.toString();
    }

    public static List<String> splitPinyinPhones(String syl) {
        String s = normalizePinyinSyllable(syl);
        if (s.isEmpty()) return Collections.singletonList("a");
        for (String ini : PINYIN_INITIALS) {
            if (s.startsWith(ini) && s.length() > ini.length()) {
                String fin = s.substring(ini.length());
                if (("j".equals(ini) || "q".equals(ini) || "x".equals(ini) || "y".equals(ini)) && fin.startsWith("u")) {
                    fin = "v" + fin.substring(1);
                }
                return Arrays.asList(ini, fin);
            }
        }
        return Collections.singletonList(s);
    }

    public int[] lookupPhoneme(String ph, String langHint) {
        String lk = langHint == null ? "mandarin" : langHint.toLowerCase(Locale.ROOT);
        List<String> prefs = LANG_PREFIX_MAP.getOrDefault(lk, Arrays.asList("zh", "cmn", "mandarin"));

        if (phonemeToId.containsKey(ph)) {
            return new int[]{phonemeToId.get(ph), langIdForToken(ph, prefs)};
        }
        List<String> allPrefs = new ArrayList<>(prefs);
        for (String extra : new String[]{"zh", "mandarin", "cmn", "yue", "ja", "en"}) {
            if (!allPrefs.contains(extra)) allPrefs.add(extra);
        }
        for (String pr : allPrefs) {
            String cand = pr + "/" + ph;
            if (phonemeToId.containsKey(cand)) {
                return new int[]{phonemeToId.get(cand), langIdForToken(cand, prefs)};
            }
        }
        String lowPh = ph.toLowerCase(Locale.ROOT);
        if (phonemeToId.containsKey(lowPh)) {
            return new int[]{phonemeToId.get(lowPh), langIdForToken(lowPh, prefs)};
        }
        String[] fallbacks = new String[]{"a", prefs.get(0) + "/a", "zh/a", "AP", "SP"};
        for (String fb : fallbacks) {
            if (phonemeToId.containsKey(fb)) {
                return new int[]{phonemeToId.get(fb), langIdForToken(fb, prefs)};
            }
        }
        return new int[]{0, 0};
    }

    private int langIdForToken(String tok, List<String> prefs) {
        int slash = tok.indexOf('/');
        if (slash > 0) {
            String lp = tok.substring(0, slash).toLowerCase(Locale.ROOT);
            Integer hit = langToId.get(lp);
            if (hit != null) return hit;
        }
        for (String pr : prefs) {
            Integer hit = langToId.get(pr);
            if (hit != null) return hit;
        }
        return 0;
    }

    public PhoneResult noteToPhones(String lyric, String ruby, String lang) {
        String rb = ruby == null ? "" : ruby.trim();
        String effLang = (lang == null || lang.trim().isEmpty()) ? "mandarin" : lang.trim().toLowerCase(Locale.ROOT);
        if (rb.startsWith("p:")) {
            String[] toks = rb.substring(2).trim().split("\\s+");
            List<String> out = new ArrayList<>();
            for (String t : toks) if (!t.isEmpty()) out.add(t);
            if (!out.isEmpty()) return new PhoneResult(out, effLang);
        }
        if (!rb.isEmpty()) {
            String rbBody = rb;
            int colon = rb.indexOf(':');
            if (colon >= 0) {
                String pref = rb.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                rbBody = rb.substring(colon + 1);
                if (!pref.isEmpty()) effLang = pref;
            }
            String lowBody = rbBody.trim().toLowerCase(Locale.ROOT);
            if (wordDict.containsKey(lowBody)) {
                return new PhoneResult(wordDict.get(lowBody), effLang);
            }
            String norm = normalizePinyinSyllable(rbBody);
            if (wordDict.containsKey(norm)) {
                return new PhoneResult(wordDict.get(norm), effLang);
            }
            return new PhoneResult(splitPinyinPhones(rbBody), effLang);
        }

        String clean = (lyric == null ? "" : lyric)
            .replaceAll("[\\s,.;:!?()\\[\\]{}'\"，。、？！：；（）【】「」『』《》…—～·]+", "");
        if (clean.isEmpty() || "-".equals(clean)) {
            return new PhoneResult(Collections.emptyList(), effLang);
        }
        String low = clean.toLowerCase(Locale.ROOT);
        if (wordDict.containsKey(low)) {
            return new PhoneResult(wordDict.get(low), effLang);
        }
        if (hanziTable != null) {
            for (int i = 0; i < clean.length(); i++) {
                char ch = clean.charAt(i);
                if (ch >= CJK_START && ch < CJK_END) {
                    String py = hanziTable.lookupChar(ch);
                    if (!py.isEmpty()) {
                        if (wordDict.containsKey(py)) {
                            return new PhoneResult(wordDict.get(py), effLang);
                        }
                        return new PhoneResult(splitPinyinPhones(py), effLang);
                    }
                }
            }
        }
        return new PhoneResult(splitPinyinPhones(low), effLang);
    }

    public static int[] allocatePhoneDurations(List<String> phones, int nFrames, double frameSec) {
        int k = phones.size();
        if (k <= 1) return new int[]{nFrames};
        if (nFrames <= k) {
            int[] d = new int[nFrames];
            Arrays.fill(d, 1);
            return d;
        }
        if (k == 2) {
            int cons = Math.max(1, Math.min((int) Math.round(0.085 / frameSec), nFrames / 3));
            return new int[]{cons, nFrames - cons};
        }
        int nucIdx = 1;
        for (int i = 0; i < k; i++) {
            String ph = phones.get(i);
            int slash = ph.indexOf('/');
            String core = (slash >= 0 ? ph.substring(slash + 1) : ph).toLowerCase(Locale.ROOT);
            if (core.indexOf('a') >= 0 || core.indexOf('e') >= 0 || core.indexOf('i') >= 0
                || core.indexOf('o') >= 0 || core.indexOf('u') >= 0 || core.indexOf('v') >= 0) {
                nucIdx = i;
                break;
            }
        }
        int shortCap = Math.max(1, Math.min((int) Math.round(0.065 / frameSec), Math.max(1, nFrames / (k + 1))));
        int[] durs = new int[k];
        Arrays.fill(durs, shortCap);
        int nonNuc = shortCap * (k - 1);
        if (nonNuc >= nFrames) {
            Arrays.fill(durs, 1);
            nonNuc = k - 1;
        }
        durs[nucIdx] = nFrames - nonNuc;
        return durs;
    }
}
