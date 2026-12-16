package studio.tymp.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

@CapacitorPlugin(name = "TympFileBridge")
public class TympFileBridgePlugin extends Plugin {
    private static final int MAX_BYTES = 64 * 1024 * 1024;
    private static final int MAX_TREE_DEPTH = 6;
    private static final String PREFS_NAME = "tymp_saf_workspace_prefs";
    private static final String KEY_TREE_URI = "tree_uri";
    private static final String KEY_DISPLAY_NAME = "display_name";

    private byte[] pendingSaveBytes = null;
    private String pendingSaveName = null;

    @PluginMethod
    public void readContentUri(PluginCall call) {
        String uriStr = call.getString("uri", "");
        if (uriStr == null || uriStr.isEmpty()) {
            call.reject("missing uri");
            return;
        }
        try {
            Uri uri = Uri.parse(uriStr);
            String displayName = queryDisplayName(uri);
            try (InputStream is = getContext().getContentResolver().openInputStream(uri)) {
                if (is == null) {
                    call.reject("cannot open content uri");
                    return;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int total = 0;
                int n;
                while ((n = is.read(buf)) >= 0) {
                    total += n;
                    if (total > MAX_BYTES) {
                        call.reject("file exceeds 64 MiB safety limit");
                        return;
                    }
                    bos.write(buf, 0, n);
                }
                byte[] raw = bos.toByteArray();
                if (raw.length == 0) {
                    call.reject("file is empty (0 bytes)");
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("name", displayName != null ? displayName : "opened.tymp");
                ret.put("base64", Base64.encodeToString(raw, Base64.NO_WRAP));
                ret.put("size", raw.length);
                call.resolve(ret);
            }
        } catch (Exception ex) {
            call.reject("failed to read content uri: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void saveWithSaf(PluginCall call) {
        String filename = call.getString("filename", "export.tymp");
        String mime = call.getString("mime", "application/octet-stream");
        String b64 = call.getString("base64", "");
        if (b64 == null || b64.isEmpty()) {
            call.reject("empty export payload");
            return;
        }
        try {
            pendingSaveBytes = Base64.decode(b64, Base64.DEFAULT);
            pendingSaveName = filename;
            if (pendingSaveBytes.length == 0) {
                pendingSaveBytes = null;
                call.reject("empty export payload (0 bytes)");
                return;
            }
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(mime != null && !mime.isEmpty() ? mime : "application/octet-stream");
            intent.putExtra(Intent.EXTRA_TITLE, filename);
            startActivityForResult(call, intent, "handleSafSaveResult");
        } catch (Exception ex) {
            pendingSaveBytes = null;
            call.reject("SAF launch failed: " + ex.getMessage(), ex);
        }
    }

    @ActivityCallback
    private void handleSafSaveResult(PluginCall call, ActivityResult result) {
        byte[] data = pendingSaveBytes;
        String defName = pendingSaveName;
        pendingSaveBytes = null;
        pendingSaveName = null;

        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("saved", false);
            call.resolve(ret);
            return;
        }
        if (data == null) {
            call.reject("export buffer lost");
            return;
        }
        Uri target = result.getData().getData();
        try (OutputStream os = getContext().getContentResolver().openOutputStream(target, "wt")) {
            if (os == null) {
                call.reject("failed to open target document");
                return;
            }
            os.write(data);
            os.flush();
            JSObject ret = new JSObject();
            ret.put("saved", true);
            ret.put("name", queryDisplayName(target) != null ? queryDisplayName(target) : defName);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("SAF write failed: " + ex.getMessage(), ex);
        }
    }

    // ==================== v1.5.0 SAF Custom Workspace Directory ====================

    @PluginMethod
    public void pickWorkspaceDirectory(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION |
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            );
            startActivityForResult(call, intent, "handlePickWorkspaceDir");
        } catch (Exception ex) {
            call.reject("无法打开系统文件夹选择器: " + ex.getMessage(), ex);
        }
    }

    @ActivityCallback
    private void handlePickWorkspaceDir(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject ret = new JSObject();
            ret.put("picked", false);
            call.resolve(ret);
            return;
        }
        Uri treeUri = result.getData().getData();
        try {
            int takeFlags = result.getData().getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            if (takeFlags == 0) {
                takeFlags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            }
            getContext().getContentResolver().takePersistableUriPermission(treeUri, takeFlags);
            String displayName = deriveTreeDisplayName(treeUri);
            SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit()
                .putString(KEY_TREE_URI, treeUri.toString())
                .putString(KEY_DISPLAY_NAME, displayName)
                .apply();
            JSObject ret = new JSObject();
            ret.put("picked", true);
            ret.put("treeUri", treeUri.toString());
            ret.put("displayName", displayName);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("持久化目录读写权限失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void getWorkspaceDirectory(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_TREE_URI, "");
        String displayName = prefs.getString(KEY_DISPLAY_NAME, "");
        if (raw == null || raw.isEmpty()) {
            JSObject ret = new JSObject();
            ret.put("configured", false);
            call.resolve(ret);
            return;
        }
        Uri treeUri = Uri.parse(raw);
        if (!hasValidTreePermission(treeUri)) {
            prefs.edit().remove(KEY_TREE_URI).remove(KEY_DISPLAY_NAME).apply();
            JSObject ret = new JSObject();
            ret.put("configured", false);
            ret.put("revoked", true);
            call.resolve(ret);
            return;
        }
        if (displayName == null || displayName.isEmpty()) {
            displayName = deriveTreeDisplayName(treeUri);
        }
        JSObject ret = new JSObject();
        ret.put("configured", true);
        ret.put("treeUri", raw);
        ret.put("displayName", displayName);
        call.resolve(ret);
    }

    @PluginMethod
    public void clearWorkspaceDirectory(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_TREE_URI, "");
        if (raw != null && !raw.isEmpty()) {
            try {
                getContext().getContentResolver().releasePersistableUriPermission(
                    Uri.parse(raw),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                );
            } catch (Exception ignored) {}
        }
        prefs.edit().remove(KEY_TREE_URI).remove(KEY_DISPLAY_NAME).apply();
        JSObject ret = new JSObject();
        ret.put("cleared", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void listTreeFiles(PluginCall call) {
        Uri treeUri = requireActiveTreeUri(call);
        if (treeUri == null) return;
        try {
            String rootDocId = DocumentsContract.getTreeDocumentId(treeUri);
            JSArray files = new JSArray();
            walkTree(treeUri, rootDocId, "", 0, files);
            JSObject ret = new JSObject();
            ret.put("files", files);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("列举自定义工作区失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void readTreeFile(PluginCall call) {
        Uri treeUri = requireActiveTreeUri(call);
        if (treeUri == null) return;
        String relPath = call.getString("path", "");
        String[] segs = parseSafeRelPath(relPath);
        if (segs == null) {
            call.reject("非法相对路径: " + relPath);
            return;
        }
        try {
            String docId = findDocumentIdByPath(treeUri, segs);
            if (docId == null) {
                JSObject ret = new JSObject();
                ret.put("found", false);
                call.resolve(ret);
                return;
            }
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            byte[] raw;
            try (InputStream is = getContext().getContentResolver().openInputStream(docUri)) {
                if (is == null) {
                    call.reject("无法读取文件: " + relPath);
                    return;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int total = 0;
                int n;
                while ((n = is.read(buf)) >= 0) {
                    total += n;
                    if (total > MAX_BYTES) {
                        call.reject("文件超过 64 MiB 上限");
                        return;
                    }
                    bos.write(buf, 0, n);
                }
                raw = bos.toByteArray();
            }
            long modMs = queryLastModified(docUri);
            JSObject ret = new JSObject();
            ret.put("found", true);
            ret.put("content", new String(raw, StandardCharsets.UTF_8));
            ret.put("size", raw.length);
            ret.put("modTime", formatIsoUtc(modMs > 0 ? modMs : System.currentTimeMillis()));
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("读取自定义工作区文件失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void writeTreeFile(PluginCall call) {
        Uri treeUri = requireActiveTreeUri(call);
        if (treeUri == null) return;
        String relPath = call.getString("path", "");
        String content = call.getString("content", "");
        String[] segs = parseSafeRelPath(relPath);
        if (segs == null) {
            call.reject("非法相对路径: " + relPath);
            return;
        }
        try {
            ContentResolver cr = getContext().getContentResolver();
            String dirDocId = DocumentsContract.getTreeDocumentId(treeUri);
            for (int i = 0; i < segs.length - 1; i++) {
                String seg = segs[i];
                String nextId = findChildByName(treeUri, dirDocId, seg, true);
                if (nextId == null) {
                    Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
                    Uri created = DocumentsContract.createDocument(cr, parentUri, DocumentsContract.Document.MIME_TYPE_DIR, seg);
                    if (created == null) {
                        call.reject("无法创建子目录: " + seg);
                        return;
                    }
                    nextId = DocumentsContract.getDocumentId(created);
                }
                dirDocId = nextId;
            }
            String leafName = segs[segs.length - 1];
            String leafDocId = findChildByName(treeUri, dirDocId, leafName, false);
            Uri leafUri;
            if (leafDocId != null) {
                leafUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, leafDocId);
            } else {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, dirDocId);
                // Use application/octet-stream so Android SAF never auto-appends `.txt` to `.tymp` or `.tympproj.json`.
                leafUri = DocumentsContract.createDocument(cr, parentUri, "application/octet-stream", leafName);
                if (leafUri == null) {
                    call.reject("无法在所选目录创建文件: " + leafName);
                    return;
                }
            }
            byte[] bytes = (content != null ? content : "").getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = cr.openOutputStream(leafUri, "wt")) {
                if (os == null) {
                    call.reject("无法写入文件: " + relPath);
                    return;
                }
                os.write(bytes);
                os.flush();
            }
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("size", bytes.length);
            ret.put("modTime", formatIsoUtc(System.currentTimeMillis()));
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("写入自定义工作区失败: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void deleteTreeFile(PluginCall call) {
        Uri treeUri = requireActiveTreeUri(call);
        if (treeUri == null) return;
        String relPath = call.getString("path", "");
        String[] segs = parseSafeRelPath(relPath);
        if (segs == null) {
            call.reject("非法相对路径: " + relPath);
            return;
        }
        try {
            String docId = findDocumentIdByPath(treeUri, segs);
            if (docId == null) {
                JSObject ret = new JSObject();
                ret.put("deleted", false);
                call.resolve(ret);
                return;
            }
            Uri docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            boolean ok = DocumentsContract.deleteDocument(getContext().getContentResolver(), docUri);
            JSObject ret = new JSObject();
            ret.put("deleted", ok);
            call.resolve(ret);
        } catch (Exception ex) {
            call.reject("删除文件失败: " + ex.getMessage(), ex);
        }
    }

    private Uri requireActiveTreeUri(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String raw = prefs.getString(KEY_TREE_URI, "");
        if (raw == null || raw.isEmpty()) {
            call.reject("未配置自定义工作区目录");
            return null;
        }
        Uri uri = Uri.parse(raw);
        if (!hasValidTreePermission(uri)) {
            call.reject("自定义工作区目录授权已失效，请重新选择文件夹");
            return null;
        }
        return uri;
    }

    private boolean hasValidTreePermission(Uri treeUri) {
        List<UriPermission> perms = getContext().getContentResolver().getPersistedUriPermissions();
        for (UriPermission p : perms) {
            if (p.getUri().equals(treeUri) && p.isReadPermission() && p.isWritePermission()) {
                return true;
            }
        }
        return false;
    }

    private String deriveTreeDisplayName(Uri treeUri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            if (docId != null && !docId.isEmpty()) {
                int colon = docId.indexOf(':');
                String clean = colon >= 0 ? docId.substring(colon + 1) : docId;
                if (!clean.isEmpty()) return clean;
                return docId;
            }
        } catch (Exception ignored) {}
        String seg = treeUri.getLastPathSegment();
        return seg != null && !seg.isEmpty() ? seg : "SAF Workspace";
    }

    private String[] parseSafeRelPath(String relPath) {
        if (relPath == null) return null;
        String clean = relPath.replace('\\', '/').trim();
        while (clean.startsWith("/")) clean = clean.substring(1);
        if (clean.isEmpty() || clean.indexOf('\0') >= 0) return null;
        String[] raw = clean.split("/");
        int count = 0;
        for (String s : raw) {
            if (s.isEmpty() || ".".equals(s)) continue;
            if ("..".equals(s)) return null;
            count++;
        }
        if (count == 0) return null;
        String[] out = new String[count];
        int idx = 0;
        for (String s : raw) {
            if (s.isEmpty() || ".".equals(s)) continue;
            out[idx++] = s;
        }
        return out;
    }

    private void walkTree(Uri treeUri, String parentDocId, String prefix, int depth, JSArray out) {
        if (depth > MAX_TREE_DEPTH) return;
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] proj = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        };
        try (Cursor c = getContext().getContentResolver().query(childrenUri, proj, null, null, null)) {
            if (c == null) return;
            while (c.moveToNext()) {
                String docId = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                long size = c.isNull(3) ? 0L : c.getLong(3);
                long modMs = c.isNull(4) ? 0L : c.getLong(4);
                if (name == null || name.isEmpty()) continue;
                if (name.startsWith(".") || name.endsWith(".tympproj.json") || name.contains(".tmp.")) continue;
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                String rel = prefix.isEmpty() ? name : (prefix + "/" + name);
                String low = name.toLowerCase(Locale.ROOT);
                JSObject item = new JSObject();
                item.put("name", name);
                item.put("path", rel);
                item.put("isDir", isDir);
                item.put("size", isDir ? 0 : size);
                item.put("modTime", formatIsoUtc(modMs > 0 ? modMs : System.currentTimeMillis()));
                item.put("isScore", !isDir && (low.endsWith(".tymp") || low.endsWith(".txt")));
                out.put(item);
                if (isDir) {
                    walkTree(treeUri, docId, rel, depth + 1, out);
                }
            }
        }
    }

    private String findDocumentIdByPath(Uri treeUri, String[] segs) {
        String curId = DocumentsContract.getTreeDocumentId(treeUri);
        for (int i = 0; i < segs.length; i++) {
            boolean wantDir = i < segs.length - 1;
            curId = findChildByName(treeUri, curId, segs[i], wantDir);
            if (curId == null) return null;
        }
        return curId;
    }

    private String findChildByName(Uri treeUri, String parentDocId, String name, boolean wantDir) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] proj = new String[]{
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        };
        try (Cursor c = getContext().getContentResolver().query(childrenUri, proj, null, null, null)) {
            if (c == null) return null;
            while (c.moveToNext()) {
                String docId = c.getString(0);
                String disp = c.getString(1);
                String mime = c.getString(2);
                if (!name.equals(disp)) continue;
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                if (wantDir == isDir) return docId;
            }
        }
        return null;
    }

    private long queryLastModified(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[]{DocumentsContract.Document.COLUMN_LAST_MODIFIED}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) {
                return c.getLong(0);
            }
        } catch (Exception ignored) {}
        return 0L;
    }

    private String formatIsoUtc(long ms) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date(ms));
    }

    private String queryDisplayName(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return c.getString(idx);
            }
        } catch (Exception ignored) {}
        return uri.getLastPathSegment();
    }
}
