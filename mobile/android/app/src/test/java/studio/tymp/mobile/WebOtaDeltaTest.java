package studio.tymp.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.Assert.*;

public class WebOtaDeltaTest {
    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private static String shaHex(byte[] b) throws Exception {
        byte[] d = MessageDigest.getInstance("SHA-256").digest(b);
        StringBuilder sb = new StringBuilder();
        for (byte x : d) sb.append(String.format(Locale.ROOT, "%02x", x & 0xff));
        return sb.toString();
    }

    @Test
    public void appliesWebDeltaReusingBaseAndVerifyingEveryHash() throws Exception {
        byte[] unchangedWasm = "UNCHANGED_WASM_BINARY_BYTES_0123456789".getBytes(StandardCharsets.UTF_8);
        byte[] oldIndex = "<!doctype html><html><body>old bundle v1.7.4 padding padding padding</body></html>".getBytes(StandardCharsets.UTF_8);
        byte[] newIndex = "<!doctype html><html><body>new bundle v1.7.5 incremental padding padding</body></html>".getBytes(StandardCharsets.UTF_8);
        byte[] newChunk = "console.log('v1.7.5 delta chunk');".getBytes(StandardCharsets.UTF_8);

        Map<String, byte[]> baseMap = new HashMap<>();
        baseMap.put("index.html", oldIndex);
        baseMap.put("wasm/tymp-core.wasm", unchangedWasm);
        baseMap.put("assets/old-chunk.js", "old".getBytes(StandardCharsets.UTF_8));

        JSONObject files = new JSONObject();
        files.put("index.html", shaHex(newIndex));
        files.put("wasm/tymp-core.wasm", shaHex(unchangedWasm));
        files.put("assets/new-chunk.js", shaHex(newChunk));

        JSONObject manifest = new JSONObject();
        manifest.put("format", "tymp-web-delta-v1");
        manifest.put("fromVersion", "1.7.4");
        manifest.put("toVersion", "1.7.5");
        manifest.put("remove", new JSONArray().put("assets/old-chunk.js"));
        manifest.put("changed", new JSONArray().put("index.html").put("assets/new-chunk.js"));
        manifest.put("files", files);

        File deltaZip = new File(tmp.getRoot(), "web-delta.zip");
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(deltaZip))) {
            zos.putNextEntry(new ZipEntry("delta-manifest.json"));
            zos.write(manifest.toString().getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();

            zos.putNextEntry(new ZipEntry("index.html"));
            zos.write(newIndex);
            zos.closeEntry();

            zos.putNextEntry(new ZipEntry("assets/new-chunk.js"));
            zos.write(newChunk);
            zos.closeEntry();
        }

        File outDir = new File(tmp.getRoot(), "applied_ota");
        int count = WebOtaManager.applyWebDeltaZipSafe(deltaZip, outDir, relPath -> {
            byte[] b = baseMap.get(relPath);
            if (b == null) throw new IOException("missing " + relPath);
            return new ByteArrayInputStream(b);
        });

        assertEquals(3, count);
        assertTrue(new File(outDir, "index.html").isFile());
        assertTrue(new File(outDir, "wasm/tymp-core.wasm").isFile());
        assertTrue(new File(outDir, "assets/new-chunk.js").isFile());
        assertFalse(new File(outDir, "assets/old-chunk.js").exists());
        assertEquals(shaHex(unchangedWasm), WebOtaManager.sha256File(new File(outDir, "wasm/tymp-core.wasm")));
        assertEquals(shaHex(newIndex), WebOtaManager.sha256File(new File(outDir, "index.html")));
    }

    @Test
    public void rejectsBaseMismatchAndCleansStagingDir() throws Exception {
        byte[] newIndex = "<!doctype html><html><body>new bundle v1.7.5 incremental padding padding</body></html>".getBytes(StandardCharsets.UTF_8);
        JSONObject files = new JSONObject();
        files.put("index.html", shaHex(newIndex));
        files.put("wasm/tymp-core.wasm", shaHex("EXPECTED_WASM".getBytes(StandardCharsets.UTF_8)));

        JSONObject manifest = new JSONObject();
        manifest.put("format", "tymp-web-delta-v1");
        manifest.put("files", files);

        File deltaZip = new File(tmp.getRoot(), "bad-base-delta.zip");
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(deltaZip))) {
            zos.putNextEntry(new ZipEntry("delta-manifest.json"));
            zos.write(manifest.toString().getBytes(StandardCharsets.UTF_8));
            zos.closeEntry();
            zos.putNextEntry(new ZipEntry("index.html"));
            zos.write(newIndex);
            zos.closeEntry();
        }

        File outDir = new File(tmp.getRoot(), "should_clean");
        try {
            WebOtaManager.applyWebDeltaZipSafe(deltaZip, outDir, relPath ->
                new ByteArrayInputStream("DIFFERENT_WASM".getBytes(StandardCharsets.UTF_8))
            );
            fail("expected base mismatch error");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_WEB_DELTA_BASE_MISMATCH"));
        }
        assertFalse(outDir.exists());
    }
}
