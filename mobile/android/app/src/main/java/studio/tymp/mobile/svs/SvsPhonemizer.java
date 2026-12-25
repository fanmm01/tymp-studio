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
        LANG_PREFIX_MAP.put("korean", Arrays.asList("ko", "kor", "kr"));
        LANG_PREFIX_MAP.put("ko", Arrays.asList("ko", "kor", "kr"));
    }

    private static final String[] YUE_ONSETS = {
        "ng", "gw", "kw", "b", "p", "m", "f", "d", "t", "n", "l",
        "g", "k", "h", "z", "c", "s", "j", "w"
    };
    private static final String[] KO_ONSETS = {"g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"};
    private static final String[] KO_VOWELS = {"a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"};
    private static final String[] KO_CODAS = {"", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"};
    private static final Map<String, List<String>> JA_DIGRAPHS = new HashMap<>();
    private static final Map<Character, List<String>> JA_SINGLE = new HashMap<>();
    private static final Map<String, List<String>> EN_LEX = new HashMap<>();
    static {
        JA_DIGRAPHS.put("きゃ", Arrays.asList("ky", "a")); JA_DIGRAPHS.put("きゅ", Arrays.asList("ky", "u")); JA_DIGRAPHS.put("きょ", Arrays.asList("ky", "o"));
        JA_DIGRAPHS.put("しゃ", Arrays.asList("sh", "a")); JA_DIGRAPHS.put("しゅ", Arrays.asList("sh", "u")); JA_DIGRAPHS.put("しょ", Arrays.asList("sh", "o")); JA_DIGRAPHS.put("しぇ", Arrays.asList("sh", "e"));
        JA_DIGRAPHS.put("ちゃ", Arrays.asList("ch", "a")); JA_DIGRAPHS.put("ちゅ", Arrays.asList("ch", "u")); JA_DIGRAPHS.put("ちょ", Arrays.asList("ch", "o")); JA_DIGRAPHS.put("ちぇ", Arrays.asList("ch", "e"));
        JA_DIGRAPHS.put("にゃ", Arrays.asList("ny", "a")); JA_DIGRAPHS.put("にゅ", Arrays.asList("ny", "u")); JA_DIGRAPHS.put("にょ", Arrays.asList("ny", "o"));
        JA_DIGRAPHS.put("ひゃ", Arrays.asList("hy", "a")); JA_DIGRAPHS.put("ひゅ", Arrays.asList("hy", "u")); JA_DIGRAPHS.put("ひょ", Arrays.asList("hy", "o"));
        JA_DIGRAPHS.put("みゃ", Arrays.asList("my", "a")); JA_DIGRAPHS.put("みゅ", Arrays.asList("my", "u")); JA_DIGRAPHS.put("みょ", Arrays.asList("my", "o"));
        JA_DIGRAPHS.put("りゃ", Arrays.asList("ry", "a")); JA_DIGRAPHS.put("りゅ", Arrays.asList("ry", "u")); JA_DIGRAPHS.put("りょ", Arrays.asList("ry", "o"));
        JA_DIGRAPHS.put("ぎゃ", Arrays.asList("gy", "a")); JA_DIGRAPHS.put("ぎゅ", Arrays.asList("gy", "u")); JA_DIGRAPHS.put("ぎょ", Arrays.asList("gy", "o"));
        JA_DIGRAPHS.put("じゃ", Arrays.asList("j", "a")); JA_DIGRAPHS.put("じゅ", Arrays.asList("j", "u")); JA_DIGRAPHS.put("じょ", Arrays.asList("j", "o")); JA_DIGRAPHS.put("じぇ", Arrays.asList("j", "e"));
        JA_DIGRAPHS.put("びゃ", Arrays.asList("by", "a")); JA_DIGRAPHS.put("びゅ", Arrays.asList("by", "u")); JA_DIGRAPHS.put("びょ", Arrays.asList("by", "o"));
        JA_DIGRAPHS.put("ぴゃ", Arrays.asList("py", "a")); JA_DIGRAPHS.put("ぴゅ", Arrays.asList("py", "u")); JA_DIGRAPHS.put("ぴょ", Arrays.asList("py", "o"));
        JA_DIGRAPHS.put("ふぁ", Arrays.asList("f", "a")); JA_DIGRAPHS.put("ふぃ", Arrays.asList("f", "i")); JA_DIGRAPHS.put("ふぇ", Arrays.asList("f", "e")); JA_DIGRAPHS.put("ふぉ", Arrays.asList("f", "o"));

        JA_SINGLE.put('あ', Collections.singletonList("a")); JA_SINGLE.put('い', Collections.singletonList("i")); JA_SINGLE.put('う', Collections.singletonList("u")); JA_SINGLE.put('え', Collections.singletonList("e")); JA_SINGLE.put('お', Collections.singletonList("o"));
        JA_SINGLE.put('か', Arrays.asList("k", "a")); JA_SINGLE.put('き', Arrays.asList("k", "i")); JA_SINGLE.put('く', Arrays.asList("k", "u")); JA_SINGLE.put('け', Arrays.asList("k", "e")); JA_SINGLE.put('こ', Arrays.asList("k", "o"));
        JA_SINGLE.put('さ', Arrays.asList("s", "a")); JA_SINGLE.put('し', Arrays.asList("sh", "i")); JA_SINGLE.put('す', Arrays.asList("s", "u")); JA_SINGLE.put('せ', Arrays.asList("s", "e")); JA_SINGLE.put('そ', Arrays.asList("s", "o"));
        JA_SINGLE.put('た', Arrays.asList("t", "a")); JA_SINGLE.put('ち', Arrays.asList("ch", "i")); JA_SINGLE.put('つ', Arrays.asList("ts", "u")); JA_SINGLE.put('て', Arrays.asList("t", "e")); JA_SINGLE.put('と', Arrays.asList("t", "o"));
        JA_SINGLE.put('な', Arrays.asList("n", "a")); JA_SINGLE.put('に', Arrays.asList("n", "i")); JA_SINGLE.put('ぬ', Arrays.asList("n", "u")); JA_SINGLE.put('ね', Arrays.asList("n", "e")); JA_SINGLE.put('の', Arrays.asList("n", "o"));
        JA_SINGLE.put('は', Arrays.asList("h", "a")); JA_SINGLE.put('ひ', Arrays.asList("h", "i")); JA_SINGLE.put('ふ', Arrays.asList("f", "u")); JA_SINGLE.put('へ', Arrays.asList("h", "e")); JA_SINGLE.put('ほ', Arrays.asList("h", "o"));
        JA_SINGLE.put('ま', Arrays.asList("m", "a")); JA_SINGLE.put('み', Arrays.asList("m", "i")); JA_SINGLE.put('む', Arrays.asList("m", "u")); JA_SINGLE.put('め', Arrays.asList("m", "e")); JA_SINGLE.put('も', Arrays.asList("m", "o"));
        JA_SINGLE.put('や', Arrays.asList("y", "a")); JA_SINGLE.put('ゆ', Arrays.asList("y", "u")); JA_SINGLE.put('よ', Arrays.asList("y", "o"));
        JA_SINGLE.put('ら', Arrays.asList("r", "a")); JA_SINGLE.put('り', Arrays.asList("r", "i")); JA_SINGLE.put('る', Arrays.asList("r", "u")); JA_SINGLE.put('れ', Arrays.asList("r", "e")); JA_SINGLE.put('ろ', Arrays.asList("r", "o"));
        JA_SINGLE.put('わ', Arrays.asList("w", "a")); JA_SINGLE.put('を', Collections.singletonList("o")); JA_SINGLE.put('ん', Collections.singletonList("N")); JA_SINGLE.put('っ', Collections.singletonList("cl"));
        JA_SINGLE.put('が', Arrays.asList("g", "a")); JA_SINGLE.put('ぎ', Arrays.asList("g", "i")); JA_SINGLE.put('ぐ', Arrays.asList("g", "u")); JA_SINGLE.put('げ', Arrays.asList("g", "e")); JA_SINGLE.put('ご', Arrays.asList("g", "o"));
        JA_SINGLE.put('ざ', Arrays.asList("z", "a")); JA_SINGLE.put('じ', Arrays.asList("j", "i")); JA_SINGLE.put('ず', Arrays.asList("z", "u")); JA_SINGLE.put('ぜ', Arrays.asList("z", "e")); JA_SINGLE.put('ぞ', Arrays.asList("z", "o"));
        JA_SINGLE.put('だ', Arrays.asList("d", "a")); JA_SINGLE.put('ぢ', Arrays.asList("j", "i")); JA_SINGLE.put('づ', Arrays.asList("z", "u")); JA_SINGLE.put('で', Arrays.asList("d", "e")); JA_SINGLE.put('ど', Arrays.asList("d", "o"));
        JA_SINGLE.put('ば', Arrays.asList("b", "a")); JA_SINGLE.put('び', Arrays.asList("b", "i")); JA_SINGLE.put('ぶ', Arrays.asList("b", "u")); JA_SINGLE.put('べ', Arrays.asList("b", "e")); JA_SINGLE.put('ぼ', Arrays.asList("b", "o"));
        JA_SINGLE.put('ぱ', Arrays.asList("p", "a")); JA_SINGLE.put('ぴ', Arrays.asList("p", "i")); JA_SINGLE.put('ぷ', Arrays.asList("p", "u")); JA_SINGLE.put('ぺ', Arrays.asList("p", "e")); JA_SINGLE.put('ぽ', Arrays.asList("p", "o"));

        EN_LEX.put("a", Collections.singletonList("ah")); EN_LEX.put("i", Collections.singletonList("ay"));
        EN_LEX.put("the", Arrays.asList("dh", "ah")); EN_LEX.put("to", Arrays.asList("t", "uw"));
        EN_LEX.put("you", Arrays.asList("y", "uw")); EN_LEX.put("me", Arrays.asList("m", "iy"));
        EN_LEX.put("my", Arrays.asList("m", "ay")); EN_LEX.put("love", Arrays.asList("l", "ah", "v"));
        EN_LEX.put("heart", Arrays.asList("hh", "aa", "r", "t")); EN_LEX.put("night", Arrays.asList("n", "ay", "t"));
        EN_LEX.put("light", Arrays.asList("l", "ay", "t")); EN_LEX.put("sky", Arrays.asList("s", "k", "ay"));
        EN_LEX.put("fly", Arrays.asList("f", "l", "ay")); EN_LEX.put("dream", Arrays.asList("d", "r", "iy", "m"));
        EN_LEX.put("rain", Arrays.asList("r", "ey", "n")); EN_LEX.put("wind", Arrays.asList("w", "ih", "n", "d"));
        EN_LEX.put("star", Arrays.asList("s", "t", "aa", "r")); EN_LEX.put("world", Arrays.asList("w", "er", "l", "d"));
        EN_LEX.put("song", Arrays.asList("s", "ao", "ng")); EN_LEX.put("sing", Arrays.asList("s", "ih", "ng"));
        EN_LEX.put("home", Arrays.asList("hh", "ow", "m")); EN_LEX.put("stay", Arrays.asList("s", "t", "ey"));
        EN_LEX.put("away", Arrays.asList("ah", "w", "ey")); EN_LEX.put("time", Arrays.asList("t", "ay", "m"));
        EN_LEX.put("free", Arrays.asList("f", "r", "iy")); EN_LEX.put("forever", Arrays.asList("f", "er", "eh", "v", "er"));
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
            boolean isPinyin = raw != null && raw.length >= 10
                && raw[0] == 'T' && raw[1] == 'Y' && raw[2] == 'P' && raw[3] == 'Y';
            boolean isJyutping = raw != null && raw.length >= 10
                && raw[0] == 'T' && raw[1] == 'Y' && raw[2] == 'J' && raw[3] == 'P';
            if (!isPinyin && !isJyutping) {
                throw new IOException("invalid hanzi table header");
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
    private final HanziTable jyutpingTable;
    private float[] spkEmbedVec;

    public SvsPhonemizer(HanziTable hanziTable) {
        this(hanziTable, null);
    }

    public SvsPhonemizer(HanziTable hanziTable, HanziTable jyutpingTable) {
        this.hanziTable = hanziTable;
        this.jyutpingTable = jyutpingTable;
    }

    public boolean hasDistinctAP() {
        Integer ap = phonemeToId.get("AP");
        Integer sp = phonemeToId.get("SP");
        return ap != null && !ap.equals(sp);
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
        for (String extra : new String[]{"zh", "mandarin", "cmn", "yue", "ja", "en", "ko"}) {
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

    public static String normalizeLangCode(String raw) {
        if (raw == null) return "auto";
        String s = raw.trim().toLowerCase(Locale.ROOT);
        if (s.isEmpty() || "auto".equals(s)) return "auto";
        if ("zh".equals(s) || "cmn".equals(s) || "mandarin".equals(s) || "zh-cn".equals(s)) return "mandarin";
        if ("yue".equals(s) || "cantonese".equals(s) || "zh-hk".equals(s)) return "cantonese";
        if ("ja".equals(s) || "jp".equals(s) || "jpn".equals(s) || "japanese".equals(s)) return "japanese";
        if ("en".equals(s) || "eng".equals(s) || "english".equals(s)) return "english";
        if ("ko".equals(s) || "kor".equals(s) || "kr".equals(s) || "korean".equals(s)) return "korean";
        return s;
    }

    public static String detectLanguage(String lyric, String ruby, String reqLang, String defaultHanzi) {
        String rb = ruby == null ? "" : ruby.trim();
        int colon = rb.indexOf(':');
        if (colon > 0) {
            String pref = rb.substring(0, colon).trim().toLowerCase(Locale.ROOT);
            if (!"p".equals(pref)) {
                String n = normalizeLangCode(pref);
                if (!"auto".equals(n)) return n;
            }
        }
        String r = normalizeLangCode(reqLang);
        if (!"auto".equals(r)) return r;
        String sample = !rb.isEmpty() ? rb : (lyric == null ? "" : lyric.trim());
        boolean hasKana = false, hasHangul = false, hasHanzi = false;
        for (int i = 0; i < sample.length(); i++) {
            char c = sample.charAt(i);
            if (c >= 0x3040 && c <= 0x30FF) hasKana = true;
            else if (c >= 0xAC00 && c <= 0xD7AF) hasHangul = true;
            else if (c >= CJK_START && c < CJK_END) hasHanzi = true;
        }
        if (hasKana) return "japanese";
        if (hasHangul) return "korean";
        if (hasHanzi) return defaultHanzi;
        if (sample.matches("^[A-Za-z][A-Za-z'’-]*$")) return "english";
        return defaultHanzi;
    }

    public static List<String> splitCantonesePhones(String jp) {
        String s = (jp == null ? "" : jp).trim().toLowerCase(Locale.ROOT).replaceAll("[1-6]", "").replaceAll("[^a-z]", "");
        if (s.isEmpty()) return Collections.singletonList("a");
        if ("m".equals(s) || "ng".equals(s)) return Collections.singletonList(s);
        for (String on : YUE_ONSETS) {
            if (s.startsWith(on) && s.length() > on.length()) {
                return Arrays.asList(on, s.substring(on.length()));
            }
        }
        return Collections.singletonList(s);
    }

    public static List<String> japaneseToPhones(String raw) {
        String src = raw == null ? "" : raw.trim();
        StringBuilder hira = new StringBuilder(src.length());
        boolean hasKana = false;
        for (int i = 0; i < src.length(); i++) {
            char c = src.charAt(i);
            if (c >= 0x30A1 && c <= 0x30F6) {
                hira.append((char) (c - 0x60));
                hasKana = true;
            } else {
                hira.append(c);
                if ((c >= 0x3040 && c <= 0x309F) || c == 'ー') hasKana = true;
            }
        }
        String hs = hira.toString();
        if (hasKana) {
            List<String> out = new ArrayList<>();
            for (int i = 0; i < hs.length(); ) {
                if (i + 1 < hs.length()) {
                    List<String> dg = JA_DIGRAPHS.get(hs.substring(i, i + 2));
                    if (dg != null) {
                        out.addAll(dg);
                        i += 2;
                        continue;
                    }
                }
                char c = hs.charAt(i);
                if (c == 'ー') {
                    for (int k = out.size() - 1; k >= 0; k--) {
                        String p = out.get(k);
                        if (p.length() == 1 && "aiueo".indexOf(p.charAt(0)) >= 0) {
                            out.add(p);
                            break;
                        }
                    }
                } else {
                    List<String> sg = JA_SINGLE.get(c);
                    if (sg != null) out.addAll(sg);
                }
                i++;
            }
            return out.isEmpty() ? Collections.singletonList("a") : out;
        }
        String low = hs.toLowerCase(Locale.ROOT).replaceAll("[^a-z]", "");
        if (low.isEmpty()) return Collections.singletonList("a");
        if ("n".equals(low)) return Collections.singletonList("N");
        // Romaji Japanese tokenizer (matches TS multiLangPhonemizer.ts)
        String[] romajiOnsets = {"sh", "ch", "ts", "ky", "gy", "ny", "hy", "by", "py", "my", "ry", "k", "g", "s", "z", "t", "d", "n", "h", "b", "p", "m", "y", "r", "w", "f", "j"};
        List<String> outR = new ArrayList<>();
        for (int i = 0; i < low.length(); ) {
            char c = low.charAt(i);
            if ("aiueo".indexOf(c) >= 0) {
                outR.add(String.valueOf(c));
                i++;
                continue;
            }
            if (c == 'n' && (i + 1 == low.length() || "aiueoy".indexOf(low.charAt(i + 1)) < 0)) {
                outR.add("N");
                i++;
                continue;
            }
            String rest = low.substring(i);
            boolean matched = false;
            for (String on : romajiOnsets) {
                if (rest.startsWith(on)) {
                    outR.add(on);
                    i += on.length();
                    matched = true;
                    break;
                }
            }
            if (!matched) i++;
        }
        return outR.isEmpty() ? Collections.singletonList("a") : outR;
    }

    public static List<String> englishToPhones(String raw) {
        String bare = (raw == null ? "" : raw).trim().toLowerCase(Locale.ROOT).replaceAll("[^a-z]", "");
        if (bare.isEmpty()) return Collections.singletonList("aa");
        List<String> hit = EN_LEX.get(bare);
        if (hit != null) return new ArrayList<>(hit);
        List<String> out = new ArrayList<>();
        for (int i = 0; i < bare.length(); ) {
            String rest = bare.substring(i);
            if (rest.startsWith("ch")) { out.add("ch"); i += 2; continue; }
            if (rest.startsWith("sh")) { out.add("sh"); i += 2; continue; }
            if (rest.startsWith("th")) { out.add("th"); i += 2; continue; }
            if (rest.startsWith("ng")) { out.add("ng"); i += 2; continue; }
            if (rest.startsWith("ee") || rest.startsWith("ea")) { out.add("iy"); i += 2; continue; }
            if (rest.startsWith("oo")) { out.add("uw"); i += 2; continue; }
            if (rest.startsWith("ou") || rest.startsWith("ow")) { out.add("aw"); i += 2; continue; }
            char c = bare.charAt(i);
            if (c == 'e' && i == bare.length() - 1 && out.size() >= 2) { i++; continue; }
            switch (c) {
                case 'a': out.add("ae"); break; case 'e': out.add("eh"); break; case 'i': out.add("ih"); break;
                case 'o': out.add("aa"); break; case 'u': out.add("ah"); break; case 'h': out.add("hh"); break;
                case 'j': out.add("jh"); break; case 'c': case 'q': case 'x': out.add("k"); break;
                case 'y': out.add(i == 0 ? "y" : "iy"); break;
                default: out.add(String.valueOf(c)); break;
            }
            i++;
        }
        return out.isEmpty() ? Collections.singletonList("aa") : out;
    }

    public static List<String> koreanToPhones(String raw) {
        List<String> out = new ArrayList<>();
        String s = raw == null ? "" : raw.trim();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= 0xAC00 && c <= 0xD7A3) {
                int idx = c - 0xAC00;
                String on = KO_ONSETS[idx / 588];
                String vw = KO_VOWELS[(idx % 588) / 28];
                String cd = KO_CODAS[idx % 28];
                if (!on.isEmpty()) out.add(on);
                out.add(vw);
                if (!cd.isEmpty()) out.add(cd);
            }
        }
        return out.isEmpty() ? Collections.singletonList("a") : out;
    }

    public PhoneResult noteToPhones(String lyric, String ruby, String lang) {
        String rb = ruby == null ? "" : ruby.trim();
        String defaultHanzi = (langToId.containsKey("yue") && !langToId.containsKey("zh") && !langToId.containsKey("cmn"))
            ? "cantonese" : "mandarin";
        String effLang = detectLanguage(lyric, rb, lang, defaultHanzi);
        if (rb.startsWith("p:")) {
            String[] toks = rb.substring(2).trim().split("\\s+");
            List<String> out = new ArrayList<>();
            for (String t : toks) if (!t.isEmpty()) out.add(t);
            if (!out.isEmpty()) return new PhoneResult(out, effLang);
        }
        if (!rb.isEmpty()) {
            int colon = rb.indexOf(':');
            String rbBody = colon >= 0 ? rb.substring(colon + 1) : rb;
            String outLang = effLang;
            if (colon > 0) {
                String pref = rb.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                if (!pref.isEmpty()) outLang = pref;
            }
            String lowBody = rbBody.trim().toLowerCase(Locale.ROOT);
            if (wordDict.containsKey(lowBody)) {
                return new PhoneResult(wordDict.get(lowBody), outLang);
            }
            if ("cantonese".equals(effLang)) {
                String noTone = lowBody.replaceAll("[1-6]", "");
                if (wordDict.containsKey(noTone)) return new PhoneResult(wordDict.get(noTone), outLang);
                return new PhoneResult(splitCantonesePhones(rbBody), outLang);
            }
            if ("japanese".equals(effLang)) return new PhoneResult(japaneseToPhones(rbBody), outLang);
            if ("english".equals(effLang)) return new PhoneResult(englishToPhones(rbBody), outLang);
            if ("korean".equals(effLang)) return new PhoneResult(koreanToPhones(rbBody), outLang);
            String norm = normalizePinyinSyllable(rbBody);
            if (wordDict.containsKey(norm)) {
                return new PhoneResult(wordDict.get(norm), outLang);
            }
            return new PhoneResult(splitPinyinPhones(rbBody), outLang);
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
        if ("japanese".equals(effLang)) return new PhoneResult(japaneseToPhones(clean), effLang);
        if ("english".equals(effLang)) return new PhoneResult(englishToPhones(clean), effLang);
        if ("korean".equals(effLang)) return new PhoneResult(koreanToPhones(clean), effLang);
        if ("cantonese".equals(effLang)) {
            if (jyutpingTable != null) {
                for (int i = 0; i < clean.length(); i++) {
                    char ch = clean.charAt(i);
                    if (ch >= CJK_START && ch < CJK_END) {
                        String jp = jyutpingTable.lookupChar(ch);
                        if (!jp.isEmpty()) {
                            String noTone = jp.replaceAll("[1-6]$", "");
                            if (wordDict.containsKey(jp)) return new PhoneResult(wordDict.get(jp), effLang);
                            if (wordDict.containsKey(noTone)) return new PhoneResult(wordDict.get(noTone), effLang);
                            return new PhoneResult(splitCantonesePhones(jp), effLang);
                        }
                    }
                }
            }
            return new PhoneResult(splitCantonesePhones(low), effLang);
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
