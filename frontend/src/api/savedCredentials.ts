/**
 * OS/WebCrypto-encrypted credential recall ("记住密码") for Mobile APK & Web PWA.
 *
 * Security model:
 *   - Android APK (Capacitor): Stored inside `TympSecureStoragePlugin` (hardware AndroidKeyStore
 *     AES-256-GCM encrypted SharedPreferences), isolated per normalized server URL.
 *   - Web PWA (HTTPS / localhost): Encrypted with a non-extractable WebCrypto AES-256-GCM
 *     `CryptoKey` persisted in IndexedDB; only `{ iv, ct }` ciphertext sits in localStorage.
 *   - Plain HTTP Web browsers (no `crypto.subtle`): Refuses to store plaintext passwords in
 *     localStorage and guides the user to browser autofill or HTTPS/Mobile APK.
 */
import { isCapacitorNative, secureGet, secureRemove, secureSet } from '../platform/mobileBridge';
import { DEFAULT_SERVER_URL, LEGACY_DEFAULT_SERVER_URL, normalizeServerUrl } from './serverProfiles';

const REMEMBER_PW_PREF_KEY = 'tymp_remember_password_pref_v1';
const WEB_CRED_INDEX_KEY = 'tymp_enc_cred_slots_v1';
const WEB_CRED_PREFIX = 'tymp_enc_cred_';
const IDB_NAME = 'tymp-studio-cred-vault';
const IDB_STORE = 'keys';
const IDB_MASTER_KEY = 'master-aes-gcm-v1';

export interface SavedCredential {
  username: string;
  password: string;
}

function slotIdForUrl(serverUrl: string): string {
  const norm =
    normalizeServerUrl(serverUrl) ||
    (typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? location.origin
      : 'same-origin');
  // Deterministic 64-bit FNV-1a pair in hex so URLs never appear verbatim in storage keys
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = norm.toLowerCase();
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function canEncryptCredentialsLocally(): boolean {
  if (isCapacitorNative()) return true;
  return (
    typeof crypto !== 'undefined' &&
    Boolean(crypto.subtle) &&
    typeof indexedDB !== 'undefined' &&
    typeof localStorage !== 'undefined'
  );
}

export function credentialStorageBackendLabel(): string {
  if (isCapacitorNative()) return '本机安全存储 AES-256 加密保存';
  if (canEncryptCredentialsLocally()) return '本机 WebCrypto AES-GCM 加密保存';
  return '当前为非 HTTPS 网页，浏览器禁用加密 API（建议用浏览器密码管理或手机 App）';
}

export function isRememberPasswordEnabled(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(REMEMBER_PW_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function setRememberPasswordEnabled(enabled: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (enabled) localStorage.setItem(REMEMBER_PW_PREF_KEY, '1');
    else localStorage.removeItem(REMEMBER_PW_PREF_KEY);
  } catch {
    /* ignore */
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function openKeyDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('open cred vault idb failed'));
  });
}

async function getOrCreateWebMasterKey(createIfMissing: boolean): Promise<CryptoKey | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof indexedDB === 'undefined') {
    return null;
  }
  const db = await openKeyDb();
  try {
    const existing = await new Promise<CryptoKey | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_MASTER_KEY);
      req.onsuccess = () => resolve((req.result as CryptoKey | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('read master key failed'));
    });
    if (existing) return existing;
    if (!createIfMissing) return null;

    // Non-extractable AES-256-GCM key: raw key bytes can NEVER be exported via JS!
    const created = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(created, IDB_MASTER_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('store master key failed'));
    });
    return created;
  } finally {
    db.close();
  }
}

function readWebSlots(): string[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(WEB_CRED_INDEX_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeWebSlots(slots: string[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (slots.length === 0) localStorage.removeItem(WEB_CRED_INDEX_KEY);
    else localStorage.setItem(WEB_CRED_INDEX_KEY, JSON.stringify([...new Set(slots)]));
  } catch {
    /* ignore */
  }
}

export async function saveCredential(serverUrl: string, username: string, password: string): Promise<boolean> {
  const u = username.trim();
  if (!u || !password) return false;
  const slot = slotIdForUrl(serverUrl);
  const payload = JSON.stringify({ username: u, password });

  if (isCapacitorNative()) {
    try {
      await secureSet(`saved_cred_${slot}`, payload);
      const slots = readWebSlots();
      if (!slots.includes(slot)) writeWebSlots([...slots, slot]);
      return true;
    } catch {
      return false;
    }
  }

  if (!canEncryptCredentialsLocally()) {
    return false;
  }

  try {
    const key = await getOrCreateWebMasterKey(true);
    if (!key) return false;
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(payload);
    const ctBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    const enc = JSON.stringify({
      v: 1,
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(ctBuf)),
    });
    localStorage.setItem(`${WEB_CRED_PREFIX}${slot}`, enc);
    const slots = readWebSlots();
    if (!slots.includes(slot)) writeWebSlots([...slots, slot]);
    return true;
  } catch {
    return false;
  }
}

async function loadSavedCredentialDirect(serverUrl: string): Promise<SavedCredential | null> {
  const slot = slotIdForUrl(serverUrl);

  if (isCapacitorNative()) {
    try {
      const raw = await secureGet(`saved_cred_${slot}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SavedCredential>;
      if (typeof parsed.username === 'string' && typeof parsed.password === 'string' && parsed.password) {
        return { username: parsed.username, password: parsed.password };
      }
      return null;
    } catch {
      return null;
    }
  }

  if (!canEncryptCredentialsLocally()) return null;
  try {
    const raw = localStorage.getItem(`${WEB_CRED_PREFIX}${slot}`);
    if (!raw) return null;
    const blob = JSON.parse(raw) as { iv?: string; ct?: string };
    if (!blob.iv || !blob.ct) return null;
    const key = await getOrCreateWebMasterKey(false);
    if (!key) return null;
    const iv = base64ToBytes(blob.iv);
    const ct = base64ToBytes(blob.ct);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      ct as unknown as BufferSource
    );
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf)) as Partial<SavedCredential>;
    if (typeof parsed.username === 'string' && typeof parsed.password === 'string' && parsed.password) {
      return { username: parsed.username, password: parsed.password };
    }
    return null;
  } catch {
    return null;
  }
}

async function clearSavedCredentialDirect(serverUrl: string): Promise<void> {
  const slot = slotIdForUrl(serverUrl);
  if (isCapacitorNative()) {
    await secureRemove(`saved_cred_${slot}`).catch(() => {});
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(`${WEB_CRED_PREFIX}${slot}`);
    } catch {
      /* ignore */
    }
  }
  writeWebSlots(readWebSlots().filter((s) => s !== slot));
}

export async function loadSavedCredential(serverUrl: string): Promise<SavedCredential | null> {
  const direct = await loadSavedCredentialDirect(serverUrl);
  if (direct) return direct;
  // Seamless migration from legacy direct-IP default (http://154.8.155.71:27865) to https://xingxu-fz.fun
  if (normalizeServerUrl(serverUrl).toLowerCase() === DEFAULT_SERVER_URL) {
    const legacy = await loadSavedCredentialDirect(LEGACY_DEFAULT_SERVER_URL);
    if (legacy) {
      const migrated = await saveCredential(DEFAULT_SERVER_URL, legacy.username, legacy.password).catch(() => false);
      if (migrated) {
        await clearSavedCredentialDirect(LEGACY_DEFAULT_SERVER_URL).catch(() => {});
      }
      return legacy;
    }
  }
  return null;
}

export async function clearSavedCredential(serverUrl: string): Promise<void> {
  await clearSavedCredentialDirect(serverUrl);
  // Also purge legacy IP slot so cleared passwords for the default domain never resurrect
  if (normalizeServerUrl(serverUrl).toLowerCase() === DEFAULT_SERVER_URL) {
    await clearSavedCredentialDirect(LEGACY_DEFAULT_SERVER_URL);
  }
}

export async function clearAllSavedCredentials(): Promise<void> {
  const slots = readWebSlots();
  for (const slot of slots) {
    if (isCapacitorNative()) {
      await secureRemove(`saved_cred_${slot}`).catch(() => {});
    }
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(`${WEB_CRED_PREFIX}${slot}`);
      } catch {
        /* ignore */
      }
    }
  }
  writeWebSlots([]);
}
