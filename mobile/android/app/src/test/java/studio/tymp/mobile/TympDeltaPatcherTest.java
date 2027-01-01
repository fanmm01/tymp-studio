package studio.tymp.mobile;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Random;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.DeflaterOutputStream;

import static org.junit.Assert.*;

public class TympDeltaPatcherTest {
    @Rule
    public TemporaryFolder tmp = new TemporaryFolder();

    private static byte[] sha256(byte[] data) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(data);
    }

    private static byte[] buildPatch(byte[] base, byte[] target, byte[] rawOps) throws Exception {
        ByteArrayOutputStream compressed = new ByteArrayOutputStream();
        try (DeflaterOutputStream def = new DeflaterOutputStream(compressed)) {
            def.write(rawOps);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        DataOutputStream dos = new DataOutputStream(out);
        dos.write("TYMPDLT1".getBytes(StandardCharsets.US_ASCII));
        dos.write(sha256(base));
        dos.write(sha256(target));
        dos.writeLong(target.length);
        dos.write(compressed.toByteArray());
        dos.flush();
        return out.toByteArray();
    }

    private File writeBytes(String name, byte[] data) throws IOException {
        File f = new File(tmp.getRoot(), name);
        try (FileOutputStream fos = new FileOutputStream(f)) {
            fos.write(data);
        }
        return f;
    }

    @Test
    public void appliesCopyAddAndInsertExactMatch() throws Exception {
        // Construct a 128 KiB ZIP-magic base and target sharing most bytes + mutated middle + inserted tail
        byte[] base = new byte[128 * 1024];
        new Random(42).nextBytes(base);
        base[0] = 0x50; base[1] = 0x4B; base[2] = 0x03; base[3] = 0x04; // PK\x03\x04

        byte[] extraTail = "NEW_V175_SIGNING_BLOCK_AND_PAYLOAD".getBytes(StandardCharsets.UTF_8);
        byte[] target = new byte[base.length + extraTail.length];
        System.arraycopy(base, 0, target, 0, base.length);
        // Mutate 2048 bytes in the middle for OP_ADD
        int addOff = 40_000;
        int addLen = 2048;
        byte[] diff = new byte[addLen];
        for (int i = 0; i < addLen; i++) {
            int delta = (i % 13 == 0) ? 7 : 0;
            target[addOff + i] = (byte) ((base[addOff + i] + delta) & 0xFF);
            diff[i] = (byte) delta;
        }
        System.arraycopy(extraTail, 0, target, base.length, extraTail.length);

        ByteArrayOutputStream ops = new ByteArrayOutputStream();
        DataOutputStream dos = new DataOutputStream(ops);
        // OP_COPY [0, addOff)
        dos.writeByte(0x01); dos.writeLong(0); dos.writeInt(addOff);
        // OP_ADD [addOff, addOff + addLen)
        dos.writeByte(0x02); dos.writeLong(addOff); dos.writeInt(addLen); dos.write(diff);
        // OP_COPY [addOff + addLen, base.length)
        int remBase = base.length - (addOff + addLen);
        dos.writeByte(0x01); dos.writeLong(addOff + addLen); dos.writeInt(remBase);
        // OP_INSERT extraTail
        dos.writeByte(0x03); dos.writeInt(extraTail.length); dos.write(extraTail);
        // OP_EOF
        dos.writeByte(0x00);
        dos.flush();

        File baseFile = writeBytes("base.apk", base);
        File patchFile = writeBytes("delta.apkdelta", buildPatch(base, target, ops.toByteArray()));
        File outFile = new File(tmp.getRoot(), "reconstructed.apk");
        String wantTargetSha = TympDeltaPatcher.toHex(sha256(target));

        AtomicInteger lastPct = new AtomicInteger(0);
        TympDeltaPatcher.PatchResult res = TympDeltaPatcher.applyPatch(
            baseFile, patchFile, outFile, wantTargetSha, new AtomicBoolean(false),
            (written, total, pct) -> lastPct.set(pct)
        );

        assertEquals(target.length, res.targetBytes);
        assertEquals(wantTargetSha, res.targetSha256);
        assertEquals(100, lastPct.get());
        assertTrue(outFile.isFile());
        assertEquals(wantTargetSha, TympDeltaPatcher.sha256Hex(outFile, null));
    }

    @Test
    public void rejectsBaseHashMismatchAndLeavesNoPartialFile() throws Exception {
        byte[] base = new byte[70 * 1024];
        base[0] = 0x50; base[1] = 0x4B; base[2] = 0x03; base[3] = 0x04;
        byte[] wrongBase = base.clone();
        wrongBase[1024] ^= 0x55;

        ByteArrayOutputStream ops = new ByteArrayOutputStream();
        DataOutputStream dos = new DataOutputStream(ops);
        dos.writeByte(0x01); dos.writeLong(0); dos.writeInt(base.length);
        dos.writeByte(0x00);
        dos.flush();

        File wrongBaseFile = writeBytes("wrong.apk", wrongBase);
        File patchFile = writeBytes("delta.apkdelta", buildPatch(base, base, ops.toByteArray()));
        File outFile = new File(tmp.getRoot(), "should_not_exist.apk");

        try {
            TympDeltaPatcher.applyPatch(wrongBaseFile, patchFile, outFile, "", new AtomicBoolean(false), null);
            fail("expected base hash mismatch error");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_DELTA_BASE_MISMATCH"));
        }
        assertFalse(outFile.exists());
    }

    @Test
    public void rejectsCancellationAndCleansOutput() throws Exception {
        byte[] base = new byte[70 * 1024];
        base[0] = 0x50; base[1] = 0x4B; base[2] = 0x03; base[3] = 0x04;
        ByteArrayOutputStream ops = new ByteArrayOutputStream();
        DataOutputStream dos = new DataOutputStream(ops);
        dos.writeByte(0x01); dos.writeLong(0); dos.writeInt(base.length);
        dos.writeByte(0x00);
        dos.flush();

        File baseFile = writeBytes("base.apk", base);
        File patchFile = writeBytes("delta.apkdelta", buildPatch(base, base, ops.toByteArray()));
        File outFile = new File(tmp.getRoot(), "cancelled.apk");

        try {
            TympDeltaPatcher.applyPatch(baseFile, patchFile, outFile, "", new AtomicBoolean(true), null);
            fail("expected cancellation error");
        } catch (IOException ex) {
            assertTrue(ex.getMessage().contains("ERR_CANCELLED"));
        }
        assertFalse(outFile.exists());
    }
}
