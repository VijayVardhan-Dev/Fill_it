import {
  createVaultLockMeta,
  importVaultKey,
  verifyVaultPassphrase,
} from './vaultCrypto.ts';
import type { VaultLockMeta, VaultLockStatus } from './types';

export const VAULT_LOCK_KEY = 'fillit_vault_lock';
export const VAULT_SESSION_KEY = 'fillit_vault_session_key';
export const VAULT_STATE_PULSE_KEY = 'fillit_vault_state_updated_at';

let memorySessionRawKey: string | null = null;
let memoryCachedKey: CryptoKey | null = null;
let memoryCachedRaw: string | null = null;

function getLocalStorageApi(): {
  get: (key: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (key: string) => Promise<void>;
} | null {
  if (typeof browser !== 'undefined' && browser.storage?.local) {
    return browser.storage.local;
  }
  return null;
}

function getSessionStorageApi(): {
  get: (key: string) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
  remove: (key: string) => Promise<void>;
} | null {
  const browserSession = typeof browser !== 'undefined'
    ? (browser.storage as unknown as { session?: {
        get: (key: string) => Promise<Record<string, unknown>>;
        set: (items: Record<string, unknown>) => Promise<void>;
        remove: (key: string) => Promise<void>;
      } })?.session
    : undefined;
  if (browserSession) return browserSession;

  const chromeSession = typeof globalThis !== 'undefined'
    ? (globalThis as { chrome?: { storage?: { session?: {
        get: (key: string) => Promise<Record<string, unknown>>;
        set: (items: Record<string, unknown>) => Promise<void>;
        remove: (key: string) => Promise<void>;
      } } } }).chrome?.storage?.session
    : undefined;
  return chromeSession ?? null;
}

export async function readVaultLockMeta(): Promise<VaultLockMeta | null> {
  const local = getLocalStorageApi();
  if (local) {
    try {
      const res = await local.get(VAULT_LOCK_KEY);
      const meta = res[VAULT_LOCK_KEY] as Partial<VaultLockMeta> | undefined;
      if (meta?.enabled && meta.saltB64 && meta.verifierIvB64 && meta.verifierCtB64) {
        return meta as VaultLockMeta;
      }
      return null;
    } catch {
      // Fallback below
    }
  }
  try {
    const raw = globalThis.localStorage?.getItem(VAULT_LOCK_KEY);
    if (!raw) return null;
    const meta = JSON.parse(raw) as Partial<VaultLockMeta>;
    if (meta?.enabled && meta.saltB64 && meta.verifierIvB64 && meta.verifierCtB64) {
      return meta as VaultLockMeta;
    }
  } catch {
    // Ignore sandboxed localStorage errors
  }
  return null;
}

export async function writeVaultLockMeta(meta: VaultLockMeta | null): Promise<void> {
  const local = getLocalStorageApi();
  if (local) {
    try {
      if (meta) await local.set({ [VAULT_LOCK_KEY]: meta });
      else await local.remove(VAULT_LOCK_KEY);
    } catch {
      // Ignore
    }
  }
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      if (meta) globalThis.localStorage.setItem(VAULT_LOCK_KEY, JSON.stringify(meta));
      else globalThis.localStorage.removeItem(VAULT_LOCK_KEY);
    }
  } catch {
    // Ignore
  }
}

export async function pulseVaultState(): Promise<void> {
  const local = getLocalStorageApi();
  if (local) {
    try {
      await local.set({ [VAULT_STATE_PULSE_KEY]: Date.now() });
    } catch {
      // Ignore
    }
  }
  try {
    if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) {
      await browser.runtime.sendMessage({ type: 'VAULT_STATUS_CHANGED' });
    }
  } catch {
    // Ignore when no extension page is listening
  }
}

export async function setActiveSessionKey(rawKeyB64: string, preImportedKey?: CryptoKey): Promise<void> {
  memorySessionRawKey = rawKeyB64;
  memoryCachedRaw = rawKeyB64;
  memoryCachedKey = preImportedKey ?? await importVaultKey(rawKeyB64);

  const session = getSessionStorageApi();
  if (session) {
    try {
      await session.set({ [VAULT_SESSION_KEY]: rawKeyB64 });
    } catch {
      // Memory cache still holds the key for the service worker lifetime
    }
  }
}

export async function clearActiveSessionKey(): Promise<void> {
  memorySessionRawKey = null;
  memoryCachedRaw = null;
  memoryCachedKey = null;
  const session = getSessionStorageApi();
  if (session) {
    try {
      await session.remove(VAULT_SESSION_KEY);
    } catch {
      // Ignore
    }
  }
}

export async function getActiveVaultKey(): Promise<CryptoKey | null> {
  let rawKeyB64: string | null = null;
  const session = getSessionStorageApi();
  if (session) {
    try {
      const res = await session.get(VAULT_SESSION_KEY);
      if (typeof res[VAULT_SESSION_KEY] === 'string' && res[VAULT_SESSION_KEY]) {
        rawKeyB64 = res[VAULT_SESSION_KEY] as string;
      } else {
        // Explicit absence in storage.session means browser restarted or lock occurred.
        memorySessionRawKey = null;
        memoryCachedRaw = null;
        memoryCachedKey = null;
        return null;
      }
    } catch {
      // Content scripts cannot access storage.session; fall back to memory only in non-session environments.
      rawKeyB64 = memorySessionRawKey;
    }
  } else {
    rawKeyB64 = memorySessionRawKey;
  }

  if (!rawKeyB64) return null;
  if (memoryCachedKey && memoryCachedRaw === rawKeyB64) return memoryCachedKey;
  memoryCachedRaw = rawKeyB64;
  memoryCachedKey = await importVaultKey(rawKeyB64);
  return memoryCachedKey;
}

export async function getVaultLockStatus(): Promise<VaultLockStatus> {
  const meta = await readVaultLockMeta();
  if (!meta?.enabled) return { enabled: false, locked: false };
  const key = await getActiveVaultKey();
  return { enabled: true, locked: key === null };
}

export async function setupVaultLockKey(passphrase: string): Promise<{ meta: VaultLockMeta; key: CryptoKey }> {
  const { meta, key, rawKeyB64 } = await createVaultLockMeta(passphrase);
  await writeVaultLockMeta(meta);
  await setActiveSessionKey(rawKeyB64, key);
  return { meta, key };
}

export async function unlockVaultWithPassphrase(passphrase: string): Promise<CryptoKey> {
  const meta = await readVaultLockMeta();
  if (!meta?.enabled) {
    throw new Error('Vault lock is not enabled.');
  }
  const { key, rawKeyB64 } = await verifyVaultPassphrase(passphrase, meta);
  await setActiveSessionKey(rawKeyB64, key);
  return key;
}
