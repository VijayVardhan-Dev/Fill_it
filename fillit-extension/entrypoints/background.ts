import { resetGraph, saveLearnedField, syncGraph, writeGraph } from '../core/db';
import { executeLiveAi } from '../core/aiCoPilotEngine';
import { BackgroundBridgeManager } from '../core/bridgeManager';
import { ensureVaultSeeded } from '../core/binaryStore';
import { getAiConfig, setAiConfig } from '../core/storageBridge';
import {
  disableVaultLock,
  enableVaultLock,
  exportEncryptedVaultBackup,
  importEncryptedVaultBackup,
  lockVault,
  unlockVault,
} from '../core/vaultCoordinator';
import { getVaultLockStatus } from '../core/vaultSession';
import type { RuntimeMessage } from '../core/types';

const BRIDGE_MESSAGE_TYPES = new Set([
  'GET_BRIDGE_STATE',
  'START_BRIDGE_SESSION',
  'RESET_BRIDGE_SESSION',
  'GET_BRIDGE_CONFIG',
  'SET_BRIDGE_CONFIG',
  'LIST_BRIDGE_FILES',
  'GET_BRIDGE_FILE_DATA',
  'DELETE_RECEIVED_FILE',
  'SAVE_RECEIVED_TO_VAULT',
  'DOWNLOAD_RECEIVED_FILE',
  'SAVE_VAULT_FILE',
  'DELETE_VAULT_FILE',
  'NOTIFY_FILES_CHANGED',
]);

export default defineBackground(() => {
  const bridgeManager = new BackgroundBridgeManager();
  void syncGraph();
  void ensureVaultSeeded();

  browser.runtime.onMessage.addListener((message: RuntimeMessage) => {
    if (message.type === 'GET_VAULT_STATUS') {
      return getVaultLockStatus();
    }
    if (message.type === 'ENABLE_VAULT_LOCK') {
      return enableVaultLock(message.passphrase ?? '');
    }
    if (message.type === 'UNLOCK_VAULT') {
      return unlockVault(message.passphrase ?? '');
    }
    if (message.type === 'LOCK_VAULT') {
      return lockVault().then(async (status) => {
        await bridgeManager.handleVaultLocked();
        return status;
      });
    }
    if (message.type === 'DISABLE_VAULT_LOCK') {
      return disableVaultLock(message.passphrase ?? '');
    }
    if (message.type === 'EXPORT_ENCRYPTED_BACKUP') {
      return exportEncryptedVaultBackup(message.passphrase ?? '');
    }
    if (message.type === 'IMPORT_ENCRYPTED_BACKUP' && message.backupFile) {
      return importEncryptedVaultBackup(message.passphrase ?? '', message.backupFile);
    }

    if (message.type === 'SAVE_LEARNED_FIELD' && message.field) {
      return saveLearnedField(message.field);
    }
    if (message.type === 'UPDATE_GRAPH' && message.graph) {
      return writeGraph(message.graph).then(() => message.graph);
    }
    if (message.type === 'RESET_DEFAULT_GRAPH') return resetGraph();
    if (message.type === 'GET_GRAPH') return syncGraph();
    if (message.type === 'GET_AI_CONFIG') return getAiConfig();
    if (message.type === 'SET_AI_CONFIG' && message.aiConfig) {
      return setAiConfig(message.aiConfig).then(() => ({ ok: true }));
    }
    if (['ASK_AI_COPILOT', 'GENERATE_TEXTAREA_DRAFTS', 'PARSE_RESUME_TEXT'].includes(message.type)) {
      return syncGraph().then((graph) => {
        if (!graph) throw new Error('Vault is locked. Unlock FillIt to use AI Co-Pilot.');
        return executeLiveAi(message, graph);
      });
    }

    if (message.type === 'OPEN_VAULT') {
      return browser.tabs.create({ url: browser.runtime.getURL('/vault.html') }).then(() => ({ ok: true }));
    }

    if (BRIDGE_MESSAGE_TYPES.has(message.type)) {
      return bridgeManager.handleRuntimeMessage(message);
    }

    return false;
  });
});
