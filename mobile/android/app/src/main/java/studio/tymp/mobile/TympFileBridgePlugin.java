package studio.tymp.mobile;

import android.app.Activity;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

@CapacitorPlugin(name = "TympFileBridge")
public class TympFileBridgePlugin extends Plugin {
    private static final int MAX_BYTES = 64 * 1024 * 1024;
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
