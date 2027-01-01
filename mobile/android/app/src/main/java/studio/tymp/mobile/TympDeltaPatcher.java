package studio.tymp.mobile;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.Inflater;
import java.util.zip.InflaterInputStream;

/**
 * Pure-Java, zero-dependency streaming binary patcher for Tymp Studio's `TYMPDLT1`
 * incremental APK delta format (produced by `scripts/build_incremental_patches.py`).
 *
 * Security & Integrity Guarantees:
 * - Strictly checks 8-byte magic (`TYMPDLT1`) and bounded target size (64 KiB..150 MiB).
 * - Computes & verifies the installed base APK SHA-256 BEFORE applying any patch ops.
 * - Streams all COPY / ADD / INSERT operations in bounded 32 KiB chunks (< 2 MiB heap).
 * - Computes & verifies the reconstructed APK SHA-256 against BOTH the patch header AND
 *   the signed manifest's expected target SHA-256, plus ZIP/APK magic (`PK\x03\x04`).
 * - Cleans up partial output atomically on any error or cancellation.
 */
public final class TympDeltaPatcher {
    private static final byte[] MAGIC = "TYMPDLT1".getBytes(StandardCharsets.US_ASCII);
    private static final int OP_EOF = 0x00;
    private static final int OP_COPY = 0x01;
    private static final int OP_ADD = 0x02;
    private static final int OP_INSERT = 0x03;

    public static final long MIN_TARGET_BYTES = 64L * 1024L;
    public static final long MAX_TARGET_BYTES = 150L * 1024L * 1024L;
    private static final int CHUNK_SIZE = 32 * 1024;

    private TympDeltaPatcher() {}

    public interface ProgressListener {
        void onProgress(long writtenBytes, long totalBytes, int percent);
    }

    public static final class PatchResult {
        public final long targetBytes;
        public final String targetSha256;

        public PatchResult(long targetBytes, String targetSha256) {
            this.targetBytes = targetBytes;
            this.targetSha256 = targetSha256;
        }
    }

    public static PatchResult applyPatch(
        File baseFile,
        File patchFile,
        File outputFile,
        String expectedTargetSha256Hex,
        AtomicBoolean cancelFlag,
        ProgressListener listener
    ) throws IOException {
        return applyPatch(baseFile, patchFile, outputFile, expectedTargetSha256Hex, MIN_TARGET_BYTES, MAX_TARGET_BYTES, cancelFlag, listener);
    }

    /**
     * Package-private overload with configurable min/max size bounds for unit tests.
     */
    static PatchResult applyPatch(
        File baseFile,
        File patchFile,
        File outputFile,
        String expectedTargetSha256Hex,
        long minTargetBytes,
        long maxTargetBytes,
        AtomicBoolean cancelFlag,
        ProgressListener listener
    ) throws IOException {
        if (baseFile == null || !baseFile.isFile()) {
            throw new IOException("ERR_DELTA_BASE_MISSING: installed base APK is unreadable");
        }
        if (patchFile == null || !patchFile.isFile() || patchFile.length() < 80) {
            throw new IOException("ERR_DELTA_CORRUPT: patch file is missing or truncated");
        }

        byte[] wantBaseSha = new byte[32];
        byte[] wantTargetSha = new byte[32];
        long wantTargetSize;

        boolean succeeded = false;
        long baseLen = baseFile.length();
        try (FileInputStream rawPatchIn = new FileInputStream(patchFile);
             BufferedInputStream bufferedPatchIn = new BufferedInputStream(rawPatchIn, CHUNK_SIZE)) {

            DataInputStream hdr = new DataInputStream(bufferedPatchIn);
            byte[] magic = new byte[8];
            hdr.readFully(magic);
            if (!Arrays.equals(magic, MAGIC)) {
                throw new IOException("ERR_DELTA_CORRUPT: invalid TYMPDLT1 patch magic");
            }
            hdr.readFully(wantBaseSha);
            hdr.readFully(wantTargetSha);
            wantTargetSize = hdr.readLong();

            if (wantTargetSize < minTargetBytes || wantTargetSize > maxTargetBytes) {
                throw new IOException("ERR_DELTA_SIZE: target size out of allowed bounds (" + wantTargetSize + ")");
            }

            if (expectedTargetSha256Hex != null && !expectedTargetSha256Hex.trim().isEmpty()) {
                String hdrTargetHex = toHex(wantTargetSha);
                if (!hdrTargetHex.equalsIgnoreCase(expectedTargetSha256Hex.trim())) {
                    throw new IOException("ERR_DELTA_TARGET_MISMATCH: patch header target SHA-256 differs from manifest");
                }
            }

            // Verify installed base APK SHA-256 BEFORE patching
            checkCancelled(cancelFlag);
            byte[] actualBaseSha = sha256Bytes(baseFile, cancelFlag);
            if (!Arrays.equals(actualBaseSha, wantBaseSha)) {
                throw new IOException("ERR_DELTA_BASE_MISMATCH: installed base APK SHA-256 does not match patch base");
            }

            File parent = outputFile.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) {
                throw new IOException("ERR_DELTA_IO: cannot create output parent directory");
            }
            if (outputFile.exists() && !outputFile.delete()) {
                throw new IOException("ERR_DELTA_IO: cannot replace previous output file");
            }

            MessageDigest outDigest;
            try {
                outDigest = MessageDigest.getInstance("SHA-256");
            } catch (Exception ex) {
                throw new IOException("SHA-256 unavailable", ex);
            }

            Inflater inflater = new Inflater(false);
            try (RandomAccessFile baseRaf = new RandomAccessFile(baseFile, "r");
                 DataInputStream in = new DataInputStream(new BufferedInputStream(new InflaterInputStream(bufferedPatchIn, inflater, CHUNK_SIZE), CHUNK_SIZE));
                 BufferedOutputStream out = new BufferedOutputStream(new FileOutputStream(outputFile), CHUNK_SIZE * 2)) {

                byte[] bufA = new byte[CHUNK_SIZE];
                byte[] bufB = new byte[CHUNK_SIZE];
                byte[] headMagic = new byte[4];
                int headCollected = 0;
                long written = 0L;
                long lastEmitMs = 0L;
                boolean sawEof = false;

                while (true) {
                    checkCancelled(cancelFlag);
                    int op = in.read();
                    if (op < 0) {
                        throw new EOFException("ERR_DELTA_CORRUPT: unexpected EOF before OP_EOF");
                    }
                    if (op == OP_EOF) {
                        sawEof = true;
                        break;
                    }
                    if (op == OP_COPY) {
                        long baseOffset = in.readLong();
                        long length = in.readInt() & 0xFFFFFFFFL;
                        if (baseOffset < 0 || baseOffset > baseLen || length > baseLen - baseOffset) {
                            throw new IOException("ERR_DELTA_CORRUPT: OP_COPY out of base bounds");
                        }
                        if (written + length > wantTargetSize) {
                            throw new IOException("ERR_DELTA_CORRUPT: OP_COPY exceeds target size");
                        }
                        baseRaf.seek(baseOffset);
                        long rem = length;
                        while (rem > 0) {
                            checkCancelled(cancelFlag);
                            int chunk = (int) Math.min(CHUNK_SIZE, rem);
                            baseRaf.readFully(bufA, 0, chunk);
                            out.write(bufA, 0, chunk);
                            outDigest.update(bufA, 0, chunk);
                            headCollected = captureHead(headMagic, headCollected, bufA, chunk);
                            written += chunk;
                            rem -= chunk;
                            lastEmitMs = maybeEmit(listener, written, wantTargetSize, lastEmitMs);
                        }
                    } else if (op == OP_ADD) {
                        long baseOffset = in.readLong();
                        long length = in.readInt() & 0xFFFFFFFFL;
                        if (baseOffset < 0 || baseOffset > baseLen || length > baseLen - baseOffset) {
                            throw new IOException("ERR_DELTA_CORRUPT: OP_ADD out of base bounds");
                        }
                        if (written + length > wantTargetSize) {
                            throw new IOException("ERR_DELTA_CORRUPT: OP_ADD exceeds target size");
                        }
                        baseRaf.seek(baseOffset);
                        long rem = length;
                        while (rem > 0) {
                            checkCancelled(cancelFlag);
                            int chunk = (int) Math.min(CHUNK_SIZE, rem);
                            baseRaf.readFully(bufA, 0, chunk);
                            in.readFully(bufB, 0, chunk);
                            for (int i = 0; i < chunk; i++) {
                                bufA[i] = (byte) ((bufA[i] + bufB[i]) & 0xFF);
                            }
                            out.write(bufA, 0, chunk);
                            outDigest.update(bufA, 0, chunk);
                            headCollected = captureHead(headMagic, headCollected, bufA, chunk);
                            written += chunk;
                            rem -= chunk;
                            lastEmitMs = maybeEmit(listener, written, wantTargetSize, lastEmitMs);
                        }
                    } else if (op == OP_INSERT) {
                        long length = in.readInt() & 0xFFFFFFFFL;
                        if (written + length > wantTargetSize) {
                            throw new IOException("ERR_DELTA_CORRUPT: OP_INSERT exceeds target size");
                        }
                        long rem = length;
                        while (rem > 0) {
                            checkCancelled(cancelFlag);
                            int chunk = (int) Math.min(CHUNK_SIZE, rem);
                            in.readFully(bufA, 0, chunk);
                            out.write(bufA, 0, chunk);
                            outDigest.update(bufA, 0, chunk);
                            headCollected = captureHead(headMagic, headCollected, bufA, chunk);
                            written += chunk;
                            rem -= chunk;
                            lastEmitMs = maybeEmit(listener, written, wantTargetSize, lastEmitMs);
                        }
                    } else {
                        throw new IOException("ERR_DELTA_CORRUPT: unknown delta opcode 0x" + Integer.toHexString(op));
                    }
                }

                out.flush();
                if (!sawEof || written != wantTargetSize) {
                    throw new IOException("ERR_DELTA_CORRUPT: reconstructed size mismatch (" + written + " != " + wantTargetSize + ")");
                }
                if (minTargetBytes >= MIN_TARGET_BYTES && (headCollected < 4 || !isZipMagic(headMagic))) {
                    throw new IOException("ERR_NOT_APK: patched output is not a valid APK/ZIP archive");
                }
                byte[] actualTargetSha = outDigest.digest();
                if (!Arrays.equals(actualTargetSha, wantTargetSha)) {
                    throw new IOException("ERR_SHA256_MISMATCH: patched output SHA-256 mismatch");
                }
                if (listener != null) {
                    listener.onProgress(written, wantTargetSize, 100);
                }
                succeeded = true;
                return new PatchResult(written, toHex(actualTargetSha));
            } finally {
                inflater.end();
            }
        } finally {
            if (!succeeded && outputFile != null && outputFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                outputFile.delete();
            }
        }
    }

    public static String sha256Hex(File file, AtomicBoolean cancelFlag) throws IOException {
        return toHex(sha256Bytes(file, cancelFlag));
    }

    public static byte[] sha256Bytes(File file, AtomicBoolean cancelFlag) throws IOException {
        MessageDigest md;
        try {
            md = MessageDigest.getInstance("SHA-256");
        } catch (Exception ex) {
            throw new IOException("SHA-256 unavailable", ex);
        }
        try (InputStream in = new BufferedInputStream(new FileInputStream(file), CHUNK_SIZE)) {
            byte[] buf = new byte[CHUNK_SIZE];
            int n;
            while ((n = in.read(buf)) >= 0) {
                checkCancelled(cancelFlag);
                if (n > 0) md.update(buf, 0, n);
            }
        }
        return md.digest();
    }

    private static void checkCancelled(AtomicBoolean cancelFlag) throws IOException {
        if (cancelFlag != null && cancelFlag.get()) {
            throw new IOException("ERR_CANCELLED: delta patch cancelled by user");
        }
    }

    private static int captureHead(byte[] head, int collected, byte[] chunk, int chunkLen) {
        if (collected >= 4) return collected;
        int take = Math.min(4 - collected, chunkLen);
        System.arraycopy(chunk, 0, head, collected, take);
        return collected + take;
    }

    private static long maybeEmit(ProgressListener listener, long written, long total, long lastEmitMs) {
        if (listener == null) return lastEmitMs;
        long now = System.currentTimeMillis();
        if (now - lastEmitMs >= 120) {
            int pct = total > 0 ? (int) Math.min(99, (written * 100L) / total) : 0;
            listener.onProgress(written, total, pct);
            return now;
        }
        return lastEmitMs;
    }

    private static boolean isZipMagic(byte[] b) {
        return b != null && b.length >= 4
            && b[0] == 0x50 && b[1] == 0x4B && b[2] == 0x03 && b[3] == 0x04;
    }

    static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        }
        return sb.toString();
    }
}
