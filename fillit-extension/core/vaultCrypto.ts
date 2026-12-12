import { base64ToBytes, bytesToBase64 } from './pipeBridge.ts';
import type {
  AiConfig,
  EncryptedBackupFile,
  EncryptedEnvelope,
  FillitBackupPayload,
  VaultLockMeta,
} from './types';

export const VAULT_KDF_ITERATIONS = 310_000;
export const VAULT_VERIFIER_TEXT = 'fillit-vault-v1';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function requireSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API is unavailable in this context.');
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<EncryptedEnvelope>;
  return record.encrypted === true && typeof record.ivB64 === 'string' && typeof record.ctB64 === 'string';
}

export function generateSalt(length = 16): Uint8Array {
  const salt = new Uint8Array(length);
  globalThis.crypto.getRandomValues(salt);
  return salt;
}

export async function deriveVaultKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = VAULT_KDF_ITERATIONS,
): Promise<{ key: CryptoKey; rawKeyB64: string }> {
  if (!passphrase) throw new Error('Passphrase or PIN cannot be empty.');
  const subtle = requireSubtle();
  const baseKey = await subtle.importKey(
    'raw',
    toArrayBuffer(textEncoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const key = await subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
  const rawBytes = new Uint8Array(await subtle.exportKey('raw', key));
  return { key, rawKeyB64: bytesToBase64(rawBytes) };
}

export async function importVaultKey(rawKeyB64: string): Promise<CryptoKey> {
  const subtle = requireSubtle();
  const rawBytes = base64ToBytes(rawKeyB64);
  if (rawBytes.byteLength !== 32) {
    throw new Error('Invalid vault session key length.');
  }
  return subtle.importKey(
    'raw',
    toArrayBuffer(rawBytes),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptBytesWithKey(
  key: CryptoKey,
  plaintext: Uint8Array,
  aad?: string,
): Promise<EncryptedEnvelope> {
  const subtle = requireSubtle();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(textEncoder.encode(aad)) }
    : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
  const ciphertext = new Uint8Array(await subtle.encrypt(params, key, toArrayBuffer(plaintext)));
  return {
    encrypted: true,
    ivB64: bytesToBase64(iv),
    ctB64: bytesToBase64(ciphertext),
  };
}

export async function decryptBytesWithKey(
  key: CryptoKey,
  envelope: EncryptedEnvelope,
  aad?: string,
): Promise<Uint8Array> {
  const subtle = requireSubtle();
  const iv = base64ToBytes(envelope.ivB64);
  const ciphertext = base64ToBytes(envelope.ctB64);
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(textEncoder.encode(aad)) }
    : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
  const plain = await subtle.decrypt(params, key, toArrayBuffer(ciphertext));
  return new Uint8Array(plain);
}

export async function encryptJsonWithKey(
  key: CryptoKey,
  value: unknown,
  aad?: string,
): Promise<EncryptedEnvelope> {
  return encryptBytesWithKey(key, textEncoder.encode(JSON.stringify(value)), aad);
}

export async function decryptJsonWithKey<T>(
  key: CryptoKey,
  envelope: EncryptedEnvelope,
  aad?: string,
): Promise<T> {
  const plain = await decryptBytesWithKey(key, envelope, aad);
  return JSON.parse(textDecoder.decode(plain)) as T;
}

export async function encryptBlobWithKey(
  key: CryptoKey,
  blob: Blob,
  aad?: string,
): Promise<Blob> {
  const subtle = requireSubtle();
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const plain = new Uint8Array(await blob.arrayBuffer());
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(textEncoder.encode(aad)) }
    : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
  const ciphertext = new Uint8Array(await subtle.encrypt(params, key, toArrayBuffer(plain)));
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, 12);
  return new Blob([combined], { type: 'application/octet-stream' });
}

export async function decryptBlobWithKey(
  key: CryptoKey,
  encryptedBlob: Blob,
  mimeType: string,
  aad?: string,
): Promise<Blob> {
  const subtle = requireSubtle();
  const raw = new Uint8Array(await encryptedBlob.arrayBuffer());
  if (raw.byteLength <= 12 + 16) {
    throw new Error('Encrypted document payload is truncated.');
  }
  const iv = raw.subarray(0, 12);
  const ciphertext = raw.subarray(12);
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(textEncoder.encode(aad)) }
    : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
  const plain = await subtle.decrypt(params, key, toArrayBuffer(ciphertext));
  return new Blob([plain], { type: mimeType || 'application/octet-stream' });
}

export async function createVaultLockMeta(
  passphrase: string,
  iterations = VAULT_KDF_ITERATIONS,
): Promise<{ meta: VaultLockMeta; key: CryptoKey; rawKeyB64: string }> {
  const salt = generateSalt(16);
  const { key, rawKeyB64 } = await deriveVaultKey(passphrase, salt, iterations);
  const verifier = await encryptBytesWithKey(key, textEncoder.encode(VAULT_VERIFIER_TEXT), 'vault-verifier');
  return {
    meta: {
      enabled: true,
      kdf: 'PBKDF2-SHA256',
      iterations,
      saltB64: bytesToBase64(salt),
      verifierIvB64: verifier.ivB64,
      verifierCtB64: verifier.ctB64,
      updatedAt: Date.now(),
    },
    key,
    rawKeyB64,
  };
}

export async function verifyVaultPassphrase(
  passphrase: string,
  meta: VaultLockMeta,
): Promise<{ key: CryptoKey; rawKeyB64: string }> {
  const salt = base64ToBytes(meta.saltB64);
  const { key, rawKeyB64 } = await deriveVaultKey(passphrase, salt, meta.iterations || VAULT_KDF_ITERATIONS);
  try {
    const plain = await decryptBytesWithKey(
      key,
      { encrypted: true, ivB64: meta.verifierIvB64, ctB64: meta.verifierCtB64 },
      'vault-verifier',
    );
    if (textDecoder.decode(plain) !== VAULT_VERIFIER_TEXT) {
      throw new Error('Invalid PIN or passphrase.');
    }
    return { key, rawKeyB64 };
  } catch {
    throw new Error('Incorrect Vault PIN or passphrase.');
  }
}

export async function createEncryptedBackup(
  passphrase: string,
  payload: FillitBackupPayload,
  iterations = VAULT_KDF_ITERATIONS,
): Promise<EncryptedBackupFile> {
  if (!passphrase || passphrase.length < 4) {
    throw new Error('Choose a backup password of at least 4 characters.');
  }
  const salt = generateSalt(16);
  const { key } = await deriveVaultKey(passphrase, salt, iterations);
  const envelope = await encryptJsonWithKey(key, payload, 'fillit-backup-v1');
  return {
    format: 'fillit-backup',
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    saltB64: bytesToBase64(salt),
    ivB64: envelope.ivB64,
    ctB64: envelope.ctB64,
    createdAt: Date.now(),
  };
}

export async function decryptEncryptedBackup(
  passphrase: string,
  backup: unknown,
): Promise<FillitBackupPayload> {
  if (!backup || typeof backup !== 'object') {
    throw new Error('Selected file is not a valid .fillit backup.');
  }
  const parsed = backup as Partial<EncryptedBackupFile>;
  if (
    parsed.format !== 'fillit-backup' ||
    parsed.version !== 1 ||
    !parsed.saltB64 ||
    !parsed.ivB64 ||
    !parsed.ctB64
  ) {
    throw new Error('Unrecognized .fillit backup format.');
  }
  const salt = base64ToBytes(parsed.saltB64);
  const iterations = parsed.iterations && Number.isFinite(parsed.iterations) ? parsed.iterations : VAULT_KDF_ITERATIONS;
  const { key } = await deriveVaultKey(passphrase, salt, iterations);
  try {
    const payload = await decryptJsonWithKey<FillitBackupPayload>(
      key,
      { encrypted: true, ivB64: parsed.ivB64, ctB64: parsed.ctB64 },
      'fillit-backup-v1',
    );
    if (!payload || !payload.graph || !Array.isArray(payload.graph.personas)) {
      throw new Error('Backup payload is invalid.');
    }
    return {
      graph: payload.graph,
      aiConfig: payload.aiConfig as AiConfig | undefined,
      documents: Array.isArray(payload.documents) ? payload.documents : [],
    };
  } catch {
    throw new Error('Incorrect backup password or corrupted .fillit file.');
  }
}
