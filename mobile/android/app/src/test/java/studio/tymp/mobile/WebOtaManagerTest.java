package studio.tymp.mobile;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.Assert.*;

public class WebOtaManagerTest {

    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private File makeZip(String name, Map<String, byte[]> files) throws IOException {
        File z = new File(tmp.getRoot(), name);
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(z), StandardCharsets.UTF_8)) {
            for (Map.Entry<String, byte[]> e : files.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue());
                zos.closeEntry();
            }
        }
        return z;
    }

    @Test
    public void zipSlipIsRejected() throws Exception {
        Map<String, byte[]> evil = new LinkedHashMap<>();
        evil.put("../escape.html", "<html>pwn</html>".getBytes(StandardCharsets.UTF_8));
        File z = makeZip("evil-ota.zip", evil);
        try {
            WebOtaManager.extractWebOtaZipSafe(z, new File(tmp.getRoot(), "out_evil"));
            fail("expected zip-slip IOException");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_ZIP_SLIP"));
        }
    }

    @Test
    public void missingIndexHtmlIsRejected() throws Exception {
        Map<String, byte[]> bad = new LinkedHashMap<>();
        bad.put("assets/app.js", "console.log('hi');".getBytes(StandardCharsets.UTF_8));
        File z = makeZip("no-index.zip", bad);
        try {
            WebOtaManager.extractWebOtaZipSafe(z, new File(tmp.getRoot(), "out_no_index"));
            fail("expected missing index.html IOException");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_OTA_INVALID_BUNDLE"));
        }
    }

    @Test
    public void validWebOtaExtractsAndStripsOrtWasmAndHashesSha256() throws Exception {
        Map<String, byte[]> good = new LinkedHashMap<>();
        good.put("index.html", "<!DOCTYPE html><html><head><title>Tymp Studio OTA</title></head><body><div id='root'></div></body></html>".getBytes(StandardCharsets.UTF_8));
        good.put("assets/main.js", "console.log('v1.6.0');".getBytes(StandardCharsets.UTF_8));
        good.put("ort-wasm/ort-wasm-simd-threaded.wasm", new byte[]{0x00, 0x61, 0x73, 0x6d});
        good.put("assets/main.js.map", "{}".getBytes(StandardCharsets.UTF_8));
        File z = makeZip("good-ota.zip", good);

        String sha = WebOtaManager.sha256File(z);
        assertEquals(64, sha.length());

        File dst = new File(tmp.getRoot(), "out_good");
        int count = WebOtaManager.extractWebOtaZipSafe(z, dst);
        assertEquals(2, count);
        assertTrue(new File(dst, "index.html").isFile());
        assertTrue(new File(dst, "assets/main.js").isFile());
        assertFalse("ort-wasm must be stripped from OTA extraction", new File(dst, "ort-wasm/ort-wasm-simd-threaded.wasm").exists());
        assertFalse("sourcemaps must be stripped", new File(dst, "assets/main.js.map").exists());
    }

    @Test
    public void invalidBundleCleansPartialExtractionDirectory() throws Exception {
        Map<String, byte[]> bad = new LinkedHashMap<>();
        bad.put("assets/chunk.js", "console.log('partial');".getBytes(StandardCharsets.UTF_8));
        File z = makeZip("partial-clean.zip", bad);
        File dst = new File(tmp.getRoot(), "out_clean_on_fail");
        try {
            WebOtaManager.extractWebOtaZipSafe(z, dst);
            fail("expected missing index.html failure");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_OTA_INVALID_BUNDLE"));
        }
        assertFalse("failed extraction must remove partial target dir", dst.exists());
    }

    @Test
    public void contentRangeStartValidationPreventsMisalignedResume() {
        assertTrue(TympAppUpdaterPlugin.isMatchingContentRange("bytes 1024-4095/8192", 1024L));
        assertTrue(TympAppUpdaterPlugin.isMatchingContentRange("BYTES 500-999/*", 500L));
        assertFalse(TympAppUpdaterPlugin.isMatchingContentRange("bytes 0-4095/8192", 1024L));
        assertFalse(TympAppUpdaterPlugin.isMatchingContentRange("bytes 2048-4095/8192", 1024L));
        assertFalse(TympAppUpdaterPlugin.isMatchingContentRange(null, 1024L));
        assertFalse(TympAppUpdaterPlugin.isMatchingContentRange("bytes 1024-4095/8192", 0L));
        assertEquals(2, WebOtaManager.MAX_UNCONFIRMED_BOOTS);
    }
}
