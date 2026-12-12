import { createUuid } from './aesGcm';
import { db, type StoredReceivedFile, type StoredVaultDocument } from './db';
import { base64ToBytes, bytesToBase64 } from './pipeBridge';
import type { ReceivedFileMeta, SerializedBridgeFile, VaultDocument, VaultFileMeta } from './types';

const LEGACY_DOCUMENTS_KEY = 'fillit_vault_documents';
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
    if (existing.length > 0) {
      return existing.sort((a, b) => b.updatedAt - a.updatedAt).map(toVaultMeta);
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

    await db.transaction('rw', db.vaultDocuments, async () => {
      const count = await db.vaultDocuments.count();
      if (count === 0) {
        await db.vaultDocuments.bulkPut(records);
      }
    });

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
  const existing = input.id ? await db.vaultDocuments.get(input.id) : undefined;
  const record: StoredVaultDocument = {
    id: input.id ?? createUuid(),
    name: input.name,
    mimeType: input.mimeType || input.blob.type || 'application/octet-stream',
    size: input.blob.size,
    category: input.category || 'Document',
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    blob: input.blob,
  };
  await db.vaultDocuments.put(record);
  return toVaultMeta(record);
}

export async function getVaultFileRecord(id: string): Promise<StoredVaultDocument | undefined> {
  return db.vaultDocuments.get(id);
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
  const record: StoredReceivedFile = {
    id: createUuid(),
    transferId: input.transferId,
    name: input.name,
    mimeType: input.mimeType || input.blob.type || 'application/octet-stream',
    size: input.blob.size,
    lastModified: input.lastModified || now,
    createdAt: now,
    savedToVault: false,
    blob: input.blob,
  };
  await db.receivedFiles.put(record);
  return toReceivedMeta(record);
}

export async function getReceivedFileRecord(id: string): Promise<StoredReceivedFile | undefined> {
  return db.receivedFiles.get(id);
}

export async function deleteReceivedFile(id: string): Promise<void> {
  await db.receivedFiles.delete(id);
}

export async function copyReceivedFileToVault(id: string, category = 'Phone Bridge'): Promise<VaultFileMeta | null> {
  const record = await db.receivedFiles.get(id);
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
