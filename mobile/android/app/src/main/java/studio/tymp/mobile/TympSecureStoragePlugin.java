package studio.tymp.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Hardware/AndroidKeyStore-backed AES-256-GCM token storage for paired Tymp Studio server credentials.
 */
@CapacitorPlugin(name = "TympSecureStorage")
public class TympSecureStoragePlugin extends Plugin {
    private static final String KEY_ALIAS = "tymp_studio_cred_aes256";
    private static final String PREF_NAME = "tymp_studio_secure_prefs";
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private static final int IV_LEN = 12;

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void set(PluginCall call) {
        String key = call.getString("key");
        String value = call.getString("value", "");
        if (key == null || key.isEmpty()) {
            call.reject("missing key");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey());
            byte[] iv = cipher.getIV();
            byte[] enc = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] blob = new byte[iv.length + enc.length];
            System.arraycopy(iv, 0, blob, 0, iv.length);
            System.arraycopy(enc, 0, blob, iv.length, enc.length);
            prefs().edit().putString(key, Base64.encodeToString(blob, Base64.NO_WRAP)).apply();
            call.resolve();
        } catch (Exception ex) {
            call.reject("secure store encrypt failed: " + ex.getMessage(), ex);
        }
    }

    @PluginMethod
    public void get(PluginCall call) {
        String key = call.getString("key");
        if (key == null || key.isEmpty()) {
            call.reject("missing key");
            return;
        }
        JSObject ret = new JSObject();
        String raw = prefs().getString(key, null);
        if (raw == null) {
            ret.put("value", (String) null);
            call.resolve(ret);
            return;
        }
        try {
            byte[] blob = Base64.decode(raw, Base64.NO_WRAP);
            if (blob.length <= IV_LEN) {
                ret.put("value", (String) null);
                call.resolve(ret);
                return;
            }
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), new GCMParameterSpec(128, blob, 0, IV_LEN));
            byte[] plain = cipher.doFinal(blob, IV_LEN, blob.length - IV_LEN);
            ret.put("value", new String(plain, StandardCharsets.UTF_8));
            call.resolve(ret);
        } catch (Exception ex) {
            ret.put("value", (String) null);
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String key = call.getString("key");
        if (key != null && !key.isEmpty()) {
            prefs().edit().remove(key).apply();
        }
        call.resolve();
    }
}
