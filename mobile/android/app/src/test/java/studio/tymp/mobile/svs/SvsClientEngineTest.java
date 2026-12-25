package studio.tymp.mobile.svs;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.Assert.*;

public class SvsClientEngineTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private File makeZip(String name, Map<String, byte[]> files, Charset cs) throws IOException {
        File z = new File(tmp.getRoot(), name);
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(z), cs)) {
            for (Map.Entry<String, byte[]> e : files.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue());
                zos.closeEntry();
            }
        }
        return z;
    }

    @Test
    public void hanziPinyinBinaryTableRoundTrip() throws Exception {
        File bin = new File("../../../frontend/public/svs/hanzi_pinyin.bin").getCanonicalFile();
        assertTrue("hanzi_pinyin.bin must exist at " + bin, bin.isFile());
        SvsPhonemizer.HanziTable table;
        try (FileInputStream fis = new FileInputStream(bin)) {
            table = SvsPhonemizer.HanziTable.parse(fis);
        }
        assertEquals("yi", table.lookupChar('一'));
        assertEquals("zhong", table.lookupChar('中'));
        assertEquals("lv", table.lookupChar('绿'));
        assertEquals("meng", table.lookupChar('梦'));
        assertEquals("chun", table.lookupChar('春'));
        assertEquals("feng", table.lookupChar('风'));
        assertEquals("", table.lookupChar('A'));
    }

    @Test
    public void multiLanguageJyutpingJapaneseEnglishKoreanPhonemizer() throws Exception {
        File pyBin = new File("../../../frontend/public/svs/hanzi_pinyin.bin").getCanonicalFile();
        File jpBin = new File("../../../frontend/public/svs/hanzi_jyutping.bin").getCanonicalFile();
        assertTrue("hanzi_jyutping.bin must exist at " + jpBin, jpBin.isFile());
        SvsPhonemizer.HanziTable pyTable;
        SvsPhonemizer.HanziTable jpTable;
        try (FileInputStream fis = new FileInputStream(pyBin)) {
            pyTable = SvsPhonemizer.HanziTable.parse(fis);
        }
        try (FileInputStream fis = new FileInputStream(jpBin)) {
            jpTable = SvsPhonemizer.HanziTable.parse(fis);
        }
        assertEquals("hoi2", jpTable.lookupChar('海'));
        assertEquals("coeng4", jpTable.lookupChar('長'));

        SvsPhonemizer ph = new SvsPhonemizer(pyTable, jpTable);
        // Cantonese
        SvsPhonemizer.PhoneResult yue = ph.noteToPhones("海", "", "cantonese");
        assertEquals("cantonese", yue.effectiveLang);
        assertEquals(Arrays.asList("h", "oi"), yue.phones);
        // Japanese Hiragana / Katakana + auto-detect
        SvsPhonemizer.PhoneResult ja = ph.noteToPhones("しゃ", "", "auto");
        assertEquals("japanese", ja.effectiveLang);
        assertEquals(Arrays.asList("sh", "a"), ja.phones);
        // English lexicon + auto-detect
        SvsPhonemizer.PhoneResult en = ph.noteToPhones("love", "", "auto");
        assertEquals("english", en.effectiveLang);
        assertEquals(Arrays.asList("l", "ah", "v"), en.phones);
        // Korean Hangul Jamo + auto-detect
        SvsPhonemizer.PhoneResult ko = ph.noteToPhones("한", "", "auto");
        assertEquals("korean", ko.effectiveLang);
        assertEquals(Arrays.asList("h", "a", "n"), ko.phones);
    }

    @Test
    public void phonemizerSupportsRubyDsdictMultilingualAndDurationAllocation() throws Exception {
        File bin = new File("../../../frontend/public/svs/hanzi_pinyin.bin").getCanonicalFile();
        SvsPhonemizer.HanziTable table;
        try (FileInputStream fis = new FileInputStream(bin)) {
            table = SvsPhonemizer.HanziTable.parse(fis);
        }

        File vbDir = tmp.newFolder("mock_vb");
        File dsmain = new File(vbDir, "dsmain");
        assertTrue(dsmain.mkdirs());
        File dsvoc = new File(vbDir, "dsvocoder");
        assertTrue(dsvoc.mkdirs());

        writeUtf8(new File(dsmain, "dsconfig.yaml"),
            "acoustic: acoustic.onnx\nsample_rate: 44100\nhop_size: 512\nmel_base: e\nmax_depth: 0.7\nspeakers:\n  - main_spk\n");
        writeUtf8(new File(dsmain, "acoustic.onnx"), "stub-acoustic");
        writeUtf8(new File(dsmain, "phonemes.json"),
            "{\"SP\":0,\"AP\":1,\"zh/ch\":2,\"zh/un\":3,\"zh/f\":4,\"zh/eng\":5,\"yue/h\":6,\"yue/oi\":7,\"zh/a\":8}");
        writeUtf8(new File(dsmain, "languages.json"), "{\"zh\":0,\"yue\":1}");
        writeUtf8(new File(dsmain, "dsdict-zh.yaml"),
            "entries:\n  - grapheme: chun\n    phonemes: [ch, un]\n  - grapheme: hoi\n    phonemes:\n      - yue/h\n      - yue/oi\n");
        writeUtf8(new File(dsvoc, "vocoder.yaml"), "model: model.onnx\nmel_base: 10\n");
        writeUtf8(new File(dsvoc, "model.onnx"), "stub-vocoder");

        // Write 16-dim little-endian float speaker embedding
        ByteBuffer emb = ByteBuffer.allocate(16 * 4).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < 16; i++) emb.putFloat(i * 0.1f);
        try (FileOutputStream fos = new FileOutputStream(new File(dsmain, "main_spk.emb"))) {
            fos.write(emb.array());
        }

        SvsVoicebankRegistry.InspectResult ins = SvsVoicebankRegistry.inspectVoicebank(vbDir);
        assertTrue(ins.ready);
        assertEquals("e", ins.acousticMelBase);
        assertEquals("10", ins.vocoderMelBase);
        assertEquals(0.7f, ins.maxDepth, 1e-4f);
        assertEquals(44100, ins.sampleRate);

        Map<String, Object> dsCfg = SvsVoicebankRegistry.loadYamlSafe(new File(ins.root, "dsconfig.yaml"));
        SvsPhonemizer ph = new SvsPhonemizer(table);
        ph.loadVoicebankAssets(ins.root, ins.baseDir, dsCfg, ins);
        assertNotNull(ph.getSpeakerEmbedding());
        assertEquals(16, ph.getSpeakerEmbedding().length);
        assertEquals(0.5f, ph.getSpeakerEmbedding()[5], 1e-5f);

        // Hanzi -> Pinyin -> dsdict -> zh/ch, zh/un
        SvsPhonemizer.PhoneResult r1 = ph.noteToPhones("春", "", "mandarin");
        assertEquals(Arrays.asList("ch", "un"), r1.phones);
        int[] chId = ph.lookupPhoneme("ch", r1.effectiveLang);
        assertEquals(2, chId[0]);
        assertEquals(0, chId[1]);

        // Pillar 2c Cantonese ruby override `yue:hoi2`
        SvsPhonemizer.PhoneResult r2 = ph.noteToPhones("海", "yue:hoi2", "mandarin");
        assertEquals("yue", r2.effectiveLang);
        assertEquals(Arrays.asList("yue/h", "yue/oi"), r2.phones);
        int[] oiId = ph.lookupPhoneme("yue/oi", r2.effectiveLang);
        assertEquals(7, oiId[0]);
        assertEquals(1, oiId[1]);

        // Raw phoneme ruby override `p:zh/f zh/eng`
        SvsPhonemizer.PhoneResult r3 = ph.noteToPhones("风", "p:zh/f zh/eng", "mandarin");
        assertEquals(Arrays.asList("zh/f", "zh/eng"), r3.phones);

        // 3-phoneme duration allocation preserves vowel nucleus
        int[] durs = SvsPhonemizer.allocatePhoneDurations(Arrays.asList("k", "aa", "t"), 40, 512.0 / 44100.0);
        assertEquals(3, durs.length);
        assertEquals(40, durs[0] + durs[1] + durs[2]);
        assertTrue("vowel nucleus must take majority of frames", durs[1] > durs[0] && durs[1] > durs[2]);
    }

    @Test
    public void zipSlipBlockedAndGb18030ZipExtractsCleanly() throws Exception {
        Map<String, byte[]> evil = new LinkedHashMap<>();
        evil.put("../escape.txt", "pwn".getBytes(StandardCharsets.UTF_8));
        File badZip = makeZip("evil.zip", evil, StandardCharsets.UTF_8);
        try {
            SvsVoicebankRegistry.extractZipSafe(badZip, new File(tmp.getRoot(), "out_evil"), null, null);
            fail("expected zip-slip IOException");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("zip-slip"));
        }

        // Valid GB18030 Chinese community voicebank archive
        Map<String, byte[]> good = new LinkedHashMap<>();
        good.put("绮萱测试/character.txt", "name=绮萱测试\n".getBytes(StandardCharsets.UTF_8));
        good.put("绮萱测试/dsconfig.yaml", "sample_rate: 44100\nhop_size: 512\n".getBytes(StandardCharsets.UTF_8));
        good.put("绮萱测试/acoustic.onnx", "fake-ac".getBytes(StandardCharsets.UTF_8));
        good.put("绮萱测试/vocoder/model.onnx", "fake-voc".getBytes(StandardCharsets.UTF_8));
        File gbkZip = makeZip("gbk.zip", good, Charset.forName("GB18030"));

        File dst = new File(tmp.getRoot(), "vb_gbk");
        SvsVoicebankRegistry.extractZipSafe(gbkZip, dst, null, null);
        SvsVoicebankRegistry.InspectResult ins = SvsVoicebankRegistry.inspectVoicebank(dst);
        assertTrue(ins.ready);
        assertEquals("绮萱测试", SvsVoicebankRegistry.parseCharacterName(dst));
    }

    @Test
    public void p02GuardsAndWavEncodingAndLruCache() throws Exception {
        // Empty notes rejected
        try {
            SvsOnnxEngine.validateNotes(Collections.emptyList());
            fail("expected empty rejection");
        } catch (IllegalArgumentException ignored) {}

        // Out-of-range duration rejected
        try {
            SvsOnnxEngine.validateNotes(Collections.singletonList(
                new SvsOnnxEngine.PhraseNote(60, 0.0, 25.0, "一", "")
            ));
            fail("expected >20s note dur rejection");
        } catch (IllegalArgumentException ignored) {}

        // Span > 30s rejected
        try {
            SvsOnnxEngine.validateNotes(Arrays.asList(
                new SvsOnnxEngine.PhraseNote(60, 0.0, 1.0, "一", ""),
                new SvsOnnxEngine.PhraseNote(62, 31.0, 1.0, "二", "")
            ));
            fail("expected >30s span rejection");
        } catch (IllegalArgumentException ignored) {}

        // WAV encoding sanitizes NaN/Inf and normalizes peak safely
        float[] pcm = new float[]{0.0f, Float.NaN, Float.POSITIVE_INFINITY, 2.0f, -2.0f};
        byte[] wav = SvsOnnxEngine.buildPcm16MonoWav(pcm, 48000);
        assertEquals(44 + pcm.length * 2, wav.length);
        assertEquals('R', wav[0]);
        assertEquals('I', wav[1]);
        assertEquals('F', wav[2]);
        assertEquals('F', wav[3]);
        int sr = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN).getInt(24);
        assertEquals(48000, sr);

        // LRU cache prunes oldest entry
        File cdir = tmp.newFolder("svs_cache");
        SvsOnnxEngine eng = new SvsOnnxEngine(cdir, 150, null);
        File oldF = new File(cdir, "old.wav");
        File newF = new File(cdir, "new.wav");
        byte[] dummy = new byte[100];
        try (FileOutputStream fos = new FileOutputStream(oldF)) { fos.write(dummy); }
        assertTrue(oldF.setLastModified(System.currentTimeMillis() - 600_000L));
        try (FileOutputStream fos = new FileOutputStream(newF)) { fos.write(dummy); }
        eng.pruneCache();
        assertFalse("oldest wav should be pruned", oldF.exists());
        assertTrue("newest wav should remain", newF.exists());
        eng.close();
    }

    @Test
    public void urlPolicyAndPresetMirrorsValid() {
        List<SvsVoicebankRegistry.VoicebankInfo> presets = SvsVoicebankRegistry.presetVoicebanks();
        assertEquals(2, presets.size());
        assertEquals("chiaki-diffsinger", presets.get(0).id);
        assertFalse("CHiAKi must include hf-mirror fallback", presets.get(0).mirrorUrls.isEmpty());
        assertTrue(SvsVoicebankRegistry.isAllowedDownloadUrl("https://hf-mirror.com/chiakic/chiaki-diffsinger/resolve/main/Chiaki.zip"));
        assertTrue(SvsVoicebankRegistry.isAllowedDownloadUrl("http://192.168.1.10:8080/voicebank.zip"));
        assertFalse(SvsVoicebankRegistry.isAllowedDownloadUrl("http://evil.example.com/vb.zip"));
        assertFalse(SvsVoicebankRegistry.isAllowedDownloadUrl("file:///etc/passwd"));
    }

    private static void writeUtf8(File f, String content) throws IOException {
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }
}
