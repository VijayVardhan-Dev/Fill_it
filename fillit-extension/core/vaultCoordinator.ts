import {
  blobToBase64,
  ensureVaultSeeded,
  getVaultFileRecord,
  migrateStoredBlobsEncryption,
  saveVaultFileBlob,
} from './binaryStore';
import { createDefaultGraph, readGraph, writeGraph } from './db';
import { base64ToBytes } from './pipeBridge';
import {
  clearPlaintextLocalStorage,
  getAiConfig,
  setAiConfig,
} from './storageBridge';
import {
  createEncryptedBackup,
  decryptEncryptedBackup,
  verifyVaultPassphrase,
} from './vaultCrypto';
import {
  clearActiveSessionKey,
  getVaultLockStatus,
  pulseVaultState,
  readVaultLockMeta,
  setupVaultLockKey,
  unlockVaultWithPassphrase,
  writeVaultLockMeta,
} from './vaultSession';
import type {
  EncryptedBackupFile,
  FillitBackupDocument,
  VaultLockStatus,
} from './types';

export async function enableVaultLock(passphrase: string): Promise<VaultLockStatus> {
  if (!passphrase || passphrase.trim().length < 4) {
    throw new Error('Choose a Vault PIN or passphrase of at least 4 characters.');
  }
  const currentMeta = await readVaultLockMeta();
  if (currentMeta?.enabled) {
    throw new Error('Vault lock is already enabled.');
  }

  await ensureVaultSeeded();
  const [graph, aiConfig] = await Promise.all([readGraph(), getAiConfig()]);
  const { key } = await setupVaultLockKey(passphrase);
  try {
    await migrateStoredBlobsEncryption('encrypt', key);
    await writeGraph(graph ?? createDefaultGraph());
    await setAiConfig(aiConfig);
    clearPlaintextLocalStorage();
  } catch (err) {
    await clearActiveSessionKey();
    await writeVaultLockMeta(null);
    throw err;
  }
  await pulseVaultState();
  return getVaultLockStatus();
}

export async function unlockVault(passphrase: string): Promise<VaultLockStatus> {
  await unlockVaultWithPassphrase(passphrase);
  await ensureVaultSeeded();
  await pulseVaultState();
  return getVaultLockStatus();
}

export async function lockVault(): Promise<VaultLockStatus> {
  await clearActiveSessionKey();
  await pulseVaultState();
  return getVaultLockStatus();
}

export async function disableVaultLock(passphrase: string): Promise<VaultLockStatus> {
  const meta = await readVaultLockMeta();
  if (!meta?.enabled) {
    return { enabled: false, locked: false };
  }
  const { key } = await verifyVaultPassphrase(passphrase, meta);
  // Ensure session key is active so readGraph/getAiConfig decrypt cleanly before writing plaintext.
  await unlockVaultWithPassphrase(passphrase);
  const [graph, aiConfig] = await Promise.all([readGraph(), getAiConfig()]);

  await writeVaultLockMeta(null);
  await clearActiveSessionKey();
  await migrateStoredBlobsEncryption('decrypt', key);
  await writeGraph(graph ?? createDefaultGraph());
  await setAiConfig(aiConfig);
  await pulseVaultState();
  return { enabled: false, locked: false };
}

export async function exportEncryptedVaultBackup(passphrase: string): Promise<EncryptedBackupFile> {
  const status = await getVaultLockStatus();
  if (status.locked) {
    throw new Error('Unlock your Vault before exporting a backup.');
  }

  const [graph, aiConfig, docsMeta] = await Promise.all([
    readGraph(),
    getAiConfig(),
    ensureVaultSeeded(),
  ]);
  const documents: FillitBackupDocument[] = [];
  for (const meta of docsMeta) {
    const rec = await getVaultFileRecord(meta.id);
    if (!rec) continue;
    documents.push({
      id: rec.id,
      name: rec.name,
      mimeType: rec.mimeType,
      category: rec.category,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      base64: await blobToBase64(rec.blob),
    });
  }

  return createEncryptedBackup(passphrase, {
    graph: graph ?? createDefaultGraph(),
    aiConfig,
    documents,
  });
}

export async function importEncryptedVaultBackup(
  passphrase: string,
  backupFile: EncryptedBackupFile,
): Promise<{ importedDocs: number }> {
  const status = await getVaultLockStatus();
  if (status.locked) {
    throw new Error('Unlock your Vault before importing a backup.');
  }

  const payload = await decryptEncryptedBackup(passphrase, backupFile);
  await writeGraph({
    ...payload.graph,
    updatedAt: Date.now(),
    isUserModified: true,
  });
  if (payload.aiConfig) {
    await setAiConfig(payload.aiConfig);
  }
  let importedDocs = 0;
  for (const doc of payload.documents) {
    const bytes = base64ToBytes(doc.base64);
    await saveVaultFileBlob({
      id: doc.id,
      name: doc.name,
      mimeType: doc.mimeType,
      category: doc.category,
      blob: new Blob([new Uint8Array(bytes)], { type: doc.mimeType || 'application/octet-stream' }),
    });
    importedDocs++;
  }
  await pulseVaultState();
  return { importedDocs };
}
