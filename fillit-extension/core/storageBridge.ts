import type { AiConfig, BridgeConfig, BridgeSessionState, KnowledgeGraph, RuntimeMessage, VaultLockStatus } from './types';
import { normalizeRelayUrl } from './pipeBridge.ts';
import { decryptJsonWithKey, encryptJsonWithKey, isEncryptedEnvelope } from './vaultCrypto.ts';
import {
  getActiveVaultKey,
  getVaultLockStatus,
  readVaultLockMeta,
  VAULT_LOCK_KEY,
  VAULT_STATE_PULSE_KEY,
} from './vaultSession.ts';

export const STORAGE_KEY = 'fillit_knowledge_graph';
export const BACKUP_STORAGE_KEY = 'fillit_knowledge_graph_backup';
export const CHANNEL_NAME = 'fillit_knowledge_graph_channel';
export const AI_CONFIG_KEY = 'fillit_ai_config';
export const BRIDGE_CONFIG_KEY = 'fillit_bridge_config';
export const BRIDGE_STATE_KEY = 'fillit_bridge_state';
export const RECEIVED_FILES_PULSE_KEY = 'fillit_received_files_updated_at';

type StorageChanges = Record<string, { newValue?: unknown }>;
type StorageListener = (changes: StorageChanges) => void;

function hasExtensionStorage(): boolean {
  return typeof browser !== 'undefined' && Boolean(browser.storage?.local);
}

function normalizeGraph(raw: unknown): KnowledgeGraph | null {
  try {
    const value = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<KnowledgeGraph> | null;
    if (!value || typeof value !== 'object' || !Array.isArray(value.personas)) return null;
    return {
      version: value.version ?? 1,
      updatedAt: value.updatedAt ?? 0,
      isUserModified: value.isUserModified ?? false,
      activePersonaId: value.activePersonaId ?? value.personas[0]?.id ?? '',
      personas: value.personas,
      projects: value.projects ?? [],
      learnedFields: value.learnedFields ?? [],
    };
  } catch {
    return null;
  }
}

function getLocalGraphCopies(): KnowledgeGraph[] {
  try {
    if (typeof globalThis.localStorage === 'undefined') return [];
    return [
      normalizeGraph(globalThis.localStorage.getItem(BACKUP_STORAGE_KEY)),
      normalizeGraph(globalThis.localStorage.getItem(STORAGE_KEY)),
    ].filter((value): value is KnowledgeGraph => value !== null);
  } catch {
    return [];
  }
}

function newestGraph(graphs: KnowledgeGraph[]): KnowledgeGraph | null {
  return graphs.reduce<KnowledgeGraph | null>(
    (newest, graph) => !newest || graph.updatedAt > newest.updatedAt ? graph : newest,
    null,
  );
}

function writeLocalStorageGraph(snapshot: KnowledgeGraph): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    const serialized = JSON.stringify(snapshot);
    globalThis.localStorage.setItem(BACKUP_STORAGE_KEY, serialized);
    globalThis.localStorage.setItem(STORAGE_KEY, serialized);
  } catch {
    // Storage is optional in ordinary web-page preview contexts.
  }
}

export function clearPlaintextLocalStorage(): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    globalThis.localStorage.removeItem(BACKUP_STORAGE_KEY);
    globalThis.localStorage.removeItem(STORAGE_KEY);
    globalThis.localStorage.removeItem(AI_CONFIG_KEY);
  } catch {
    // Ignore
  }
}

async function getStoredGraph(): Promise<KnowledgeGraph | null> {
  const lockMeta = await readVaultLockMeta();
  if (lockMeta?.enabled) {
    clearPlaintextLocalStorage();
    const key = await getActiveVaultKey();
    if (!key) {
      // Content scripts cannot access browser.storage.session directly; ask background if unlocked.
      if (typeof browser !== 'undefined' && browser.runtime?.sendMessage && !hasSessionAccess()) {
        try {
          return normalizeGraph(await browser.runtime.sendMessage({ type: 'GET_GRAPH' }));
        } catch {
          return null;
        }
      }
      return null;
    }
    if (hasExtensionStorage()) {
      try {
        const result = await browser.storage.local.get(STORAGE_KEY);
        const raw = result[STORAGE_KEY];
        if (isEncryptedEnvelope(raw)) {
          return normalizeGraph(await decryptJsonWithKey<KnowledgeGraph>(key, raw, 'fillit-graph'));
        }
        return normalizeGraph(raw);
      } catch {
        return null;
      }
    }
    return null;
  }

  const localGraph = newestGraph(getLocalGraphCopies());
  let extensionGraph: KnowledgeGraph | null = null;
  if (hasExtensionStorage()) {
    try {
      const result = await browser.storage.local.get(STORAGE_KEY);
      extensionGraph = normalizeGraph(result[STORAGE_KEY]);
    } catch {
      // Fall through to the page-local fallback when the extension API is unavailable.
    }
  }
  const winner = newestGraph([localGraph, extensionGraph].filter((value): value is KnowledgeGraph => value !== null));
  if (!winner) return null;

  // Only sync stores that are actually behind the winner so reads stay idempotent.
  if (hasExtensionStorage() && (!extensionGraph || winner.updatedAt > extensionGraph.updatedAt)) {
    try {
      await browser.storage.local.set({ [STORAGE_KEY]: winner });
    } catch {
      // Non-fatal
    }
  }
  if (!localGraph || winner.updatedAt > localGraph.updatedAt) {
    writeLocalStorageGraph(winner);
  }
  return winner;
}

function hasSessionAccess(): boolean {
  try {
    return typeof browser !== 'undefined' && Boolean((browser.storage as unknown as { session?: unknown })?.session);
  } catch {
    return false;
  }
}

function getFallbackAiConfig(): AiConfig | null {
  try {
    const raw = globalThis.localStorage?.getItem(AI_CONFIG_KEY);
    return raw ? JSON.parse(raw) as AiConfig : null;
  } catch {
    return null;
  }
}

export async function getAiConfig(): Promise<AiConfig> {
  const fallback: AiConfig = { provider: 'local', apiKey: '', model: 'gemini-2.0-flash' };
  const lockMeta = await readVaultLockMeta();
  if (lockMeta?.enabled) {
    clearPlaintextLocalStorage();
    const key = await getActiveVaultKey();
    if (!key) return fallback;
    if (hasExtensionStorage()) {
      try {
        const result = await browser.storage.local.get(AI_CONFIG_KEY);
        const raw = result[AI_CONFIG_KEY];
        if (isEncryptedEnvelope(raw)) {
          const decrypted = await decryptJsonWithKey<Partial<AiConfig>>(key, raw, 'fillit-ai-config');
          return { ...fallback, ...decrypted };
        }
        return { ...fallback, ...(raw as Partial<AiConfig> | undefined) };
      } catch {
        return fallback;
      }
    }
    return fallback;
  }

  if (hasExtensionStorage()) {
    try {
      const result = await browser.storage.local.get(AI_CONFIG_KEY);
      return { ...fallback, ...(result[AI_CONFIG_KEY] as Partial<AiConfig> | undefined) };
    } catch {
      // Use the local preview fallback when the extension API is unavailable.
    }
  }
  return { ...fallback, ...(getFallbackAiConfig() ?? {}) };
}

export async function setAiConfig(config: AiConfig): Promise<void> {
  const snapshot = { ...config };
  const lockMeta = await readVaultLockMeta();
  if (lockMeta?.enabled) {
    clearPlaintextLocalStorage();
    const key = await getActiveVaultKey();
    if (!key) throw new Error('Vault is locked. Unlock it before changing AI settings.');
    if (hasExtensionStorage()) {
      const envelope = await encryptJsonWithKey(key, snapshot, 'fillit-ai-config');
      await browser.storage.local.set({ [AI_CONFIG_KEY]: envelope });
    }
    return;
  }

  if (hasExtensionStorage()) {
    try {
      await browser.storage.local.set({ [AI_CONFIG_KEY]: snapshot });
      return;
    } catch {
      // Use localStorage in localhost previews.
    }
  }
  try {
    globalThis.localStorage?.setItem(AI_CONFIG_KEY, JSON.stringify(snapshot));
  } catch {
    // Storage is optional in ordinary web-page preview contexts.
  }
}

export async function setStoredGraph(graph: KnowledgeGraph): Promise<void> {
  const snapshot = {
    ...graph,
    updatedAt: graph.updatedAt || Date.now(),
    isUserModified: graph.isUserModified ?? false,
  };
  const lockMeta = await readVaultLockMeta();
  if (lockMeta?.enabled) {
    clearPlaintextLocalStorage();
    const key = await getActiveVaultKey();
    if (!key) throw new Error('Vault is locked. Unlock it before saving profile changes.');
    if (hasExtensionStorage()) {
      const envelope = await encryptJsonWithKey(key, snapshot, 'fillit-graph');
      await browser.storage.local.set({ [STORAGE_KEY]: envelope });
    }
    return;
  }

  if (hasExtensionStorage()) {
    try {
      await browser.storage.local.set({ [STORAGE_KEY]: snapshot });
    } catch {
      // Keep the local backup when extension storage is unavailable.
    }
  }
  writeLocalStorageGraph(snapshot);
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(CHANNEL_NAME);
      channel.postMessage(snapshot);
      channel.close();
    }
  } catch {
    // BroadcastChannel is optional.
  }
}

export async function getGraphSnapshot(): Promise<KnowledgeGraph | null> {
  return getStoredGraph();
}

export function subscribeToGraph(callback: (graph: KnowledgeGraph | null) => void): () => void {
  const listener: StorageListener = (changes) => {
    if (changes[STORAGE_KEY]) {
      const raw = changes[STORAGE_KEY].newValue;
      const normalized = normalizeGraph(raw);
      if (normalized) {
        callback(normalized);
      } else {
        void getStoredGraph().then(callback);
      }
      return;
    }
    if (changes[VAULT_LOCK_KEY] || changes[VAULT_STATE_PULSE_KEY]) {
      void getStoredGraph().then(callback);
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== BACKUP_STORAGE_KEY && event.key !== STORAGE_KEY) return;
    const normalized = normalizeGraph(event.newValue);
    if (normalized) callback(normalized);
  };

  let browserSubscribed = false;
  if (hasExtensionStorage()) {
    try {
      browser.storage.onChanged.addListener(listener);
      browserSubscribed = true;
    } catch {
      // Fall through to local event channels.
    }
  }

  let channel: BroadcastChannel | null = null;
  try {
    channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
  } catch {
    channel = null;
  }
  const onMessage = (event: MessageEvent<KnowledgeGraph>) => {
    const normalized = normalizeGraph(event.data);
    if (normalized) callback(normalized);
  };
  channel?.addEventListener('message', onMessage);
  globalThis.addEventListener?.('storage', onStorage);
  return () => {
    if (browserSubscribed) browser.storage.onChanged.removeListener(listener);
    channel?.removeEventListener('message', onMessage);
    channel?.close();
    globalThis.removeEventListener?.('storage', onStorage);
  };
}

export async function sendGraphMessage(message: RuntimeMessage): Promise<KnowledgeGraph | null> {
  if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) {
    try {
      return await browser.runtime.sendMessage(message) as KnowledgeGraph | null;
    } catch {
      // A regular web tab has no extension runtime; use the local fallback.
    }
  }
  if (message.type === 'UPDATE_GRAPH' && message.graph) {
    await setStoredGraph(message.graph);
    return message.graph;
  }
  return null;
}

export function defaultBridgeConfig(): BridgeConfig {
  const isDev = Boolean(import.meta.env?.DEV);
  const envLan = isDev ? normalizeRelayUrl(import.meta.env?.VITE_LAN_ORIGIN as string | undefined) : '';
  return {
    lanRelayUrl: envLan,
    autoDownload: false,
  };
}

export async function getBridgeConfig(): Promise<BridgeConfig> {
  const defaults = defaultBridgeConfig();
  if (hasExtensionStorage()) {
    try {
      const result = await browser.storage.local.get(BRIDGE_CONFIG_KEY);
      const saved = result[BRIDGE_CONFIG_KEY] as Partial<BridgeConfig> | undefined;
      if (saved) {
        return {
          lanRelayUrl: saved.lanRelayUrl !== undefined ? normalizeRelayUrl(saved.lanRelayUrl) : defaults.lanRelayUrl,
          autoDownload: Boolean(saved.autoDownload),
        };
      }
    } catch {
      // Fallback below
    }
  }
  try {
    const raw = globalThis.localStorage?.getItem(BRIDGE_CONFIG_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<BridgeConfig>;
      return {
        lanRelayUrl: saved.lanRelayUrl !== undefined ? normalizeRelayUrl(saved.lanRelayUrl) : defaults.lanRelayUrl,
        autoDownload: Boolean(saved.autoDownload),
      };
    }
  } catch {
    // Ignore
  }
  return defaults;
}

export async function setBridgeConfig(patch: Partial<BridgeConfig>): Promise<BridgeConfig> {
  const current = await getBridgeConfig();
  const next: BridgeConfig = {
    lanRelayUrl: patch.lanRelayUrl !== undefined ? normalizeRelayUrl(patch.lanRelayUrl) : current.lanRelayUrl,
    autoDownload: patch.autoDownload !== undefined ? Boolean(patch.autoDownload) : current.autoDownload,
  };
  if (hasExtensionStorage()) {
    try {
      await browser.storage.local.set({ [BRIDGE_CONFIG_KEY]: next });
    } catch {
      // Fallback below
    }
  }
  try {
    globalThis.localStorage?.setItem(BRIDGE_CONFIG_KEY, JSON.stringify(next));
  } catch {
    // Ignore
  }
  return next;
}

export async function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T | null> {
  if (typeof browser !== 'undefined' && browser.runtime?.sendMessage) {
    try {
      return await browser.runtime.sendMessage(message) as T;
    } catch {
      return null;
    }
  }
  return null;
}

export async function sendRuntimeMessageStrict<T = unknown>(message: RuntimeMessage): Promise<T> {
  if (typeof browser === 'undefined' || !browser.runtime?.sendMessage) {
    throw new Error('Extension runtime is unavailable.');
  }
  return await browser.runtime.sendMessage(message) as T;
}

export function subscribeToBridgeStorage(callbacks: {
  onState?(state: BridgeSessionState): void;
  onFilesChanged?(): void;
  onConfig?(config: BridgeConfig): void;
}): () => void {
  let lastStateSignature = '';
  const emitState = (state: BridgeSessionState) => {
    const signature = [
      state.sessionId,
      state.bridgeUrl,
      state.transportMode,
      state.connectionState,
      state.peerConnected ? 1 : 0,
      state.transferProgress,
      state.activeFileName,
      state.lastError,
      state.updatedAt,
    ].join('|');
    if (signature === lastStateSignature) return;
    lastStateSignature = signature;
    callbacks.onState?.(state);
  };

  const listener: StorageListener = (changes) => {
    const state = changes[BRIDGE_STATE_KEY]?.newValue as BridgeSessionState | undefined;
    if (state) emitState(state);
    if (changes[RECEIVED_FILES_PULSE_KEY]) callbacks.onFilesChanged?.();
    const cfg = changes[BRIDGE_CONFIG_KEY]?.newValue as BridgeConfig | undefined;
    if (cfg) callbacks.onConfig?.(cfg);
  };
  let subscribed = false;
  if (hasExtensionStorage()) {
    try {
      browser.storage.onChanged.addListener(listener);
      subscribed = true;
    } catch {
      // Ignore
    }
  }
  const onRuntimeMsg = (msg: RuntimeMessage) => {
    if (msg?.type === 'BRIDGE_STATE_CHANGED' && msg.bridgeState) {
      emitState(msg.bridgeState);
    } else if (msg?.type === 'RECEIVED_FILES_CHANGED') {
      callbacks.onFilesChanged?.();
    }
  };
  let msgSubscribed = false;
  if (typeof browser !== 'undefined' && browser.runtime?.onMessage) {
    try {
      browser.runtime.onMessage.addListener(onRuntimeMsg);
      msgSubscribed = true;
    } catch {
      // Ignore
    }
  }
  return () => {
    if (subscribed) browser.storage.onChanged.removeListener(listener);
    if (msgSubscribed) browser.runtime.onMessage.removeListener(onRuntimeMsg);
  };
}

export function subscribeToVaultStatus(callback: (status: VaultLockStatus) => void): () => void {
  const emit = () => {
    void getVaultLockStatus().then(callback);
  };
  const listener: StorageListener = (changes) => {
    if (changes[VAULT_LOCK_KEY] || changes[VAULT_STATE_PULSE_KEY]) {
      emit();
    }
  };
  let storageSubscribed = false;
  if (hasExtensionStorage()) {
    try {
      browser.storage.onChanged.addListener(listener);
      storageSubscribed = true;
    } catch {
      // Ignore
    }
  }
  const onRuntimeMsg = (msg: RuntimeMessage) => {
    if (msg?.type === 'VAULT_STATUS_CHANGED') {
      emit();
    }
  };
  let msgSubscribed = false;
  if (typeof browser !== 'undefined' && browser.runtime?.onMessage) {
    try {
      browser.runtime.onMessage.addListener(onRuntimeMsg);
      msgSubscribed = true;
    } catch {
      // Ignore
    }
  }
  return () => {
    if (storageSubscribed) browser.storage.onChanged.removeListener(listener);
    if (msgSubscribed) browser.runtime.onMessage.removeListener(onRuntimeMsg);
  };
}
