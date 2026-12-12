import { createUuid } from './aesGcm';
import { db, type StoredReceivedFile, type StoredVaultDocument } from './db';
import { base64ToBytes, bytesToBase64 } from './pipeBridge';
import { decryptBlobWithKey, encryptBlobWithKey } from './vaultCrypto';
import {
  clearLegacyDocumentsKey,
  isVaultSeededFlag,
  LEGACY_DOCUMENTS_KEY,
  markVaultSeededFlag,
  resolveVaultSeedDecision,
} from './vaultSeedState.ts';
import { getActiveVaultKey, readVaultLockMeta } from './vaultSession';
import type { ReceivedFileMeta, SerializedBridgeFile, VaultDocument, VaultFileMeta } from './types';

let seedPromise: Promise<VaultFileMeta[]> | null = null;

function toVaultMeta(doc: StoredVaultDocument): VaultFileMeta {
  return {
    id: doc.id,
    name: doc.name,
    mimeType: doc.mimeType,
    size: doc.size,
    category: doc.category,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function toReceivedMeta(file: StoredReceivedFile): ReceivedFileMeta {
  return {
    id: file.id,
    transferId: file.transferId,
    name: file.name,
    mimeType: file.mimeType,
    size: file.size,
    lastModified: file.lastModified,
    createdAt: file.createdAt,
    savedToVault: file.savedToVault,
  };
}

async function readLegacyDocuments(): Promise<VaultDocument[]> {
  try {
    if (typeof browser !== 'undefined' && browser.storage?.local) {
      const res = await browser.storage.local.get(LEGACY_DOCUMENTS_KEY);
      const raw = res[LEGACY_DOCUMENTS_KEY];
      if (Array.isArray(raw) && raw.length > 0) {
        return raw.filter(
          (item): item is VaultDocument =>
            Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.dataUrl === 'string'),
        );
      }
    }
  } catch {
    // Ignore storage unavailable in non-extension contexts.
  }
  try {
    const rawStr = globalThis.localStorage?.getItem(LEGACY_DOCUMENTS_KEY);
    if (rawStr) {
      const parsed = JSON.parse(rawStr) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is VaultDocument =>
            Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.dataUrl === 'string'),
        );
      }
    }
  } catch {
    // Ignore sandboxed localStorage errors.
  }
  return [];
}

function dataUrlToBlob(dataUrl: string, fallbackMime: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return new Blob([], { type: fallbackMime });
  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/^data:([^;]+)/i);
  const mime = mimeMatch?.[1] || fallbackMime || 'application/octet-stream';
  if (header.includes(';base64')) {
    return new Blob([new Uint8Array(base64ToBytes(body))], { type: mime });
  }
  return new Blob([decodeURIComponent(body)], { type: mime });
}

export async function ensureVaultSeeded(): Promise<VaultFileMeta[]> {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const existing = await db.vaultDocuments.toArray();
    const alreadySeeded = await isVaultSeededFlag();
    const lockMeta = await readVaultLockMeta();
    const activeKey = lockMeta?.enabled ? await getActiveVaultKey() : null;
    const decision = resolveVaultSeedDecision({
      existingCount: existing.length,
      alreadySeeded,
      lockEnabled: Boolean(lockMeta?.enabled),
      hasActiveKey: Boolean(activeKey),
    });

    if (decision === 'return_existing') {
      await markVaultSeededFlag();
      return existing.sort((a, b) => b.updatedAt - a.updatedAt).map(toVaultMeta);
    }
    if (decision === 'skip_seeded' || decision === 'skip_locked') {
      return [];
    }

    const legacy = await readLegacyDocuments();
    let records: StoredVaultDocument[];
    if (legacy.length > 0) {
      records = legacy.map((doc) => {
        const blob = dataUrlToBlob(doc.dataUrl, doc.mimeType);
        return {
          id: doc.id || createUuid(),
          name: doc.name,
          mimeType: doc.mimeType || blob.type || 'application/octet-stream',
          size: blob.size || doc.size,
          category: doc.category || 'Document',
          createdAt: doc.createdAt || Date.now(),
          updatedAt: doc.updatedAt || Date.now(),
          blob,
        };
      });
    } else {
      const { generateSeedDocuments } = await import('./fileSeedGenerator');
      records = await generateSeedDocuments();
    }

    if (activeKey) {
      records = await Promise.all(
        records.map(async (doc) => ({
          ...doc,
          encrypted: true,
          blob: await encryptBlobWithKey(activeKey, doc.blob, `vault-doc:${doc.id}`),
        })),
      );
    }

    await db.transaction('rw', db.vaultDocuments, async () => {
      const count = await db.vaultDocuments.count();
      if (count === 0) {
        await db.vaultDocuments.bulkPut(records);
      }
    });
    if (legacy.length > 0) {
      await clearLegacyDocumentsKey();
    }
    await markVaultSeededFlag();

    const finalDocs = await db.vaultDocuments.toArray();
    return finalDocs.sort((a, b) => b.updatedAt - a.updatedAt).map(toVaultMeta);
  })().finally(() => {
    seedPromise = null;
  });
  return seedPromise;
}

export async function listVaultFilesMeta(): Promise<VaultFileMeta[]> {
  return ensureVaultSeeded();
}

export async function saveVaultFileBlob(input: {
  id?: string;
  name: string;
  mimeType: string;
  category?: string;
  blob: Blob;
}): Promise<VaultFileMeta> {
  const now = Date.now();
  const id = input.id ?? createUuid();
  const existing = input.id ? await db.vaultDocuments.get(input.id) : undefined;
  const lockMeta = await readVaultLockMeta();
  let storedBlob = input.blob;
  let encrypted = false;
  if (lockMeta?.enabled) {
    const key = await getActiveVaultKey();
    if (!key) throw new Error('Vault is locked. Unlock it before saving documents.');
    storedBlob = await encryptBlobWithKey(key, input.blob, `vault-doc:${id}`);
    encrypted = true;
  }
  const record: StoredVaultDocument = {
    id,
    name: input.name,
    mimeType: input.mimeType || input.blob.type || 'application/octet-stream',
    size: input.blob.size,
    category: input.category || 'Document',
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    encrypted,
    blob: storedBlob,
  };
  await db.vaultDocuments.put(record);
  return toVaultMeta(record);
}

export async function getVaultFileRecord(id: string): Promise<StoredVaultDocument | undefined> {
  const record = await db.vaultDocuments.get(id);
  if (!record) return undefined;
  if (!record.encrypted) return record;
  const key = await getActiveVaultKey();
  if (!key) return undefined;
  const plainBlob = await decryptBlobWithKey(key, record.blob, record.mimeType, `vault-doc:${record.id}`);
  return { ...record, encrypted: false, blob: plainBlob };
}

export async function deleteVaultFile(id: string): Promise<void> {
  await db.vaultDocuments.delete(id);
}

export async function listReceivedFilesMeta(): Promise<ReceivedFileMeta[]> {
  const rows = await db.receivedFiles.toArray();
  return rows.sort((a, b) => b.createdAt - a.createdAt).map(toReceivedMeta);
}

export async function saveReceivedFileBlob(input: {
  transferId: string;
  name: string;
  mimeType: string;
  lastModified: number;
  blob: Blob;
}): Promise<ReceivedFileMeta> {
  const now = Date.now();
  const id = createUuid();
  const lockMeta = await readVaultLockMeta();
  let storedBlob = input.blob;
  let encrypted = false;
  if (lockMeta?.enabled) {
    const key = await getActiveVaultKey();
    if (!key) throw new Error('Vault is locked. Unlock Vault to receive files securely.');
    storedBlob = await encryptBlobWithKey(key, input.blob, `received-doc:${id}`);
    encrypted = true;
  }
  const record: StoredReceivedFile = {
    id,
    transferId: input.transferId,
    name: input.name,
    mimeType: input.mimeType || input.blob.type || 'application/octet-stream',
    size: input.blob.size,
    lastModified: input.lastModified || now,
    createdAt: now,
    savedToVault: false,
    encrypted,
    blob: storedBlob,
  };
  await db.receivedFiles.put(record);
  return toReceivedMeta(record);
}

export async function getReceivedFileRecord(id: string): Promise<StoredReceivedFile | undefined> {
  const record = await db.receivedFiles.get(id);
  if (!record) return undefined;
  if (!record.encrypted) return record;
  const key = await getActiveVaultKey();
  if (!key) return undefined;
  const plainBlob = await decryptBlobWithKey(key, record.blob, record.mimeType, `received-doc:${record.id}`);
  return { ...record, encrypted: false, blob: plainBlob };
}

export async function deleteReceivedFile(id: string): Promise<void> {
  await db.receivedFiles.delete(id);
}

export async function copyReceivedFileToVault(id: string, category = 'Phone Bridge'): Promise<VaultFileMeta | null> {
  const record = await getReceivedFileRecord(id);
  if (!record) return null;
  const vaultMeta = await saveVaultFileBlob({
    name: record.name,
    mimeType: record.mimeType,
    category,
    blob: record.blob,
  });
  await db.receivedFiles.update(id, { savedToVault: true });
  return vaultMeta;
}

export async function migrateStoredBlobsEncryption(
  mode: 'encrypt' | 'decrypt',
  key: CryptoKey,
): Promise<void> {
  const [vaultRows, receivedRows] = await Promise.all([
    db.vaultDocuments.toArray(),
    db.receivedFiles.toArray(),
  ]);

  const nextVault: StoredVaultDocument[] = [];
  for (const row of vaultRows) {
    if (mode === 'encrypt' && !row.encrypted) {
      nextVault.push({
        ...row,
        encrypted: true,
        blob: await encryptBlobWithKey(key, row.blob, `vault-doc:${row.id}`),
      });
    } else if (mode === 'decrypt' && row.encrypted) {
      nextVault.push({
        ...row,
        encrypted: false,
        blob: await decryptBlobWithKey(key, row.blob, row.mimeType, `vault-doc:${row.id}`),
      });
    }
  }

  const nextReceived: StoredReceivedFile[] = [];
  for (const row of receivedRows) {
    if (mode === 'encrypt' && !row.encrypted) {
      nextReceived.push({
        ...row,
        encrypted: true,
        blob: await encryptBlobWithKey(key, row.blob, `received-doc:${row.id}`),
      });
    } else if (mode === 'decrypt' && row.encrypted) {
      nextReceived.push({
        ...row,
        encrypted: false,
        blob: await decryptBlobWithKey(key, row.blob, row.mimeType, `received-doc:${row.id}`),
      });
    }
  }

  if (nextVault.length || nextReceived.length) {
    await db.transaction('rw', [db.vaultDocuments, db.receivedFiles], async () => {
      if (nextVault.length) await db.vaultDocuments.bulkPut(nextVault);
      if (nextReceived.length) await db.receivedFiles.bulkPut(nextReceived);
    });
  }
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buffer));
}

export async function blobToDataUrl(blob: Blob, mimeType?: string): Promise<string> {
  const base64 = await blobToBase64(blob);
  const type = mimeType || blob.type || 'application/octet-stream';
  return `data:${type};base64,${base64}`;
}

export function serializedBridgeFileToFile(payload: SerializedBridgeFile): File {
  const bytes = base64ToBytes(payload.base64);
  return new File([new Uint8Array(bytes)], payload.name, {
    type: payload.mimeType || 'application/octet-stream',
    lastModified: payload.lastModified || Date.now(),
  });
}

export async function serializeVaultFileForMessage(id: string): Promise<SerializedBridgeFile | null> {
  const record = await getVaultFileRecord(id);
  if (!record) return null;
  return {
    id: record.id,
    name: record.name,
    mimeType: record.mimeType,
    size: record.size,
    lastModified: record.updatedAt,
    base64: await blobToBase64(record.blob),
  };
}

export async function serializeReceivedFileForMessage(id: string): Promise<SerializedBridgeFile | null> {
  const record = await getReceivedFileRecord(id);
  if (!record) return null;
  return {
    id: record.id,
    name: record.name,
    mimeType: record.mimeType,
    size: record.size,
    lastModified: record.lastModified,
    base64: await blobToBase64(record.blob),
  };
}
