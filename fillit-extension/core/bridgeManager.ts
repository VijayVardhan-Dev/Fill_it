import { createUuid } from './aesGcm';
import {
  blobToDataUrl,
  copyReceivedFileToVault,
  deleteReceivedFile,
  deleteVaultFile,
  getReceivedFileRecord,
  listReceivedFilesMeta,
  listVaultFilesMeta,
  saveReceivedFileBlob,
  saveVaultFileBlob,
  serializeReceivedFileForMessage,
  serializeVaultFileForMessage,
} from './binaryStore';
import {
  base64ToBytes,
  base64UrlToBytes,
  buildBridgeShareUrl,
  createBridgeSessionCredentials,
  decodeChunkFrame,
  decryptManifest,
  toWebSocketUrl,
  type TransferManifest,
} from './pipeBridge';
import {
  BRIDGE_STATE_KEY,
  getBridgeConfig,
  RECEIVED_FILES_PULSE_KEY,
  setBridgeConfig,
} from './storageBridge';
import { getVaultLockStatus } from './vaultSession';
import type {
  BridgeConfig,
  BridgeConnectionState,
  BridgeSessionState,
  RuntimeMessage,
} from './types';

const CREDENTIALS_KEY = 'fillit_bridge_credentials';

interface StoredCredentials {
  sessionId: string;
  keyBase64: string;
  createdAt: number;
}

interface PendingTransfer {
  manifest: TransferManifest;
  chunks: Array<Uint8Array | null>;
  receivedCount: number;
  updatedAt: number;
}

function sanitizeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return cleaned || `fillit-file-${Date.now()}`;
}

function isPrivateLanHostname(hostname: string): boolean {
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  if (hostname.startsWith('192.168.') || hostname.startsWith('10.')) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
}

const STALE_TRANSFER_MS = 5 * 60_000;
const MAX_ORPHAN_CHUNKS_PER_TRANSFER = 200;

export class BackgroundBridgeManager {
  private credentials: StoredCredentials | null = null;
  private rawKey: Uint8Array | null = null;
  private clientId = createUuid();
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private useHttpFallback = false;
  private pollSeq = 0;
  private reconnectAttempts = 0;
  private activeConnectionUrl = '';
  private started = false;
  private startEpoch = 0;
  private pollAbort: AbortController | null = null;
  private transfers = new Map<string, PendingTransfer>();
  private orphanChunks = new Map<string, { updatedAt: number; items: Array<{ chunkIndex: number; totalChunks: number; plaintext: Uint8Array }> }>();
  private localHealthCache = new Map<string, { isLocal: boolean; checkedAt: number }>();

  private state: BridgeSessionState = {
    sessionId: '',
    keyBase64: '',
    relayUrl: '',
    bridgeUrl: '',
    transportMode: 'unconfigured',
    connectionState: 'idle',
    peerConnected: false,
    transferProgress: 0,
    activeFileName: '',
    lastError: '',
    updatedAt: Date.now(),
  };

  private async ensureCredentials(forceNew = false): Promise<StoredCredentials> {
    if (!forceNew && this.credentials) return this.credentials;
    if (!forceNew) {
      try {
        const res = await browser.storage.local.get(CREDENTIALS_KEY);
        const saved = res[CREDENTIALS_KEY] as Partial<StoredCredentials> | undefined;
        if (saved?.sessionId && saved?.keyBase64) {
          this.credentials = {
            sessionId: saved.sessionId,
            keyBase64: saved.keyBase64,
            createdAt: saved.createdAt || Date.now(),
          };
          this.rawKey = base64UrlToBytes(this.credentials.keyBase64);
          return this.credentials;
        }
      } catch {
        // Generate fresh credentials below
      }
    }
    const fresh = createBridgeSessionCredentials();
    this.credentials = {
      sessionId: fresh.sessionId,
      keyBase64: fresh.keyBase64,
      createdAt: Date.now(),
    };
    this.rawKey = fresh.rawKey;
    try {
      await browser.storage.local.set({ [CREDENTIALS_KEY]: this.credentials });
    } catch {
      // Non-fatal
    }
    return this.credentials;
  }

  private async discoverLocalRelayOrigin(): Promise<{ qrRelayUrl: string; connectRelayUrl: string } | null> {
    for (const port of [3000, 3001]) {
      const loopback = `http://127.0.0.1:${port}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 500);
      try {
        const res = await fetch(`${loopback}/health`, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) continue;
        const data = await res.json() as { ok?: boolean; service?: string; lanOrigin?: string };
        if (data?.ok && data.service === 'fillit-bridge-relay' && data.lanOrigin) {
          return { qrRelayUrl: data.lanOrigin.replace(/\/+$/, ''), connectRelayUrl: loopback };
        }
      } catch {
        // Port not listening
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  private async resolveTargetAsync(config: BridgeConfig, creds: StoredCredentials): Promise<{
    transportMode: 'lan' | 'unconfigured';
    qrRelayUrl: string;
    connectRelayUrl: string;
    bridgeUrl: string;
  }> {
    const syncTarget = this.resolveTarget(config, creds);
    if (syncTarget.transportMode === 'lan') return syncTarget;
    const discovered = await this.discoverLocalRelayOrigin();
    if (!discovered) return syncTarget;
    return {
      transportMode: 'lan',
      qrRelayUrl: discovered.qrRelayUrl,
      connectRelayUrl: discovered.connectRelayUrl,
      bridgeUrl: buildBridgeShareUrl({
        baseUrl: discovered.qrRelayUrl,
        bridgePath: '/bridge',
        sessionId: creds.sessionId,
        keyBase64: creds.keyBase64,
      }),
    };
  }

  private resolveTarget(config: BridgeConfig, creds: StoredCredentials): {
    transportMode: 'lan' | 'unconfigured';
    qrRelayUrl: string;
    connectRelayUrl: string;
    bridgeUrl: string;
  } {
    const lanUrl = config.lanRelayUrl.trim().replace(/\/+$/, '');
    const isDev = Boolean(import.meta.env?.DEV);
    const envLan = isDev ? ((import.meta.env?.VITE_LAN_ORIGIN as string | undefined) ?? '').trim().replace(/\/+$/, '') : '';
    const target = lanUrl || envLan;

    if (!target) {
      return {
        transportMode: 'unconfigured',
        qrRelayUrl: '',
        connectRelayUrl: '',
        bridgeUrl: '',
      };
    }

    // On Windows, connecting locally via 127.0.0.1 avoids firewall hairpin issues
    // while the QR code still gives the phone the scannable LAN IP.
    let connectRelayUrl = target;
    if (envLan && target === envLan) {
      try {
        const parsed = new URL(target);
        connectRelayUrl = `${parsed.protocol}//127.0.0.1${parsed.port ? `:${parsed.port}` : ''}`;
      } catch {
        connectRelayUrl = target;
      }
    }

    return {
      transportMode: 'lan',
      qrRelayUrl: target,
      connectRelayUrl,
      bridgeUrl: buildBridgeShareUrl({
        baseUrl: target,
        bridgePath: '/bridge',
        sessionId: creds.sessionId,
        keyBase64: creds.keyBase64,
      }),
    };
  }

  private async publishState(patch: Partial<BridgeSessionState>): Promise<BridgeSessionState> {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: Date.now(),
    };
    try {
      await browser.storage.local.set({ [BRIDGE_STATE_KEY]: this.state });
    } catch {
      // Ignore
    }
    try {
      await browser.runtime.sendMessage({ type: 'BRIDGE_STATE_CHANGED', bridgeState: this.state });
    } catch {
      // No extension page listening
    }
    return this.state;
  }

  private async notifyFilesChanged(): Promise<void> {
    try {
      await browser.storage.local.set({ [RECEIVED_FILES_PULSE_KEY]: Date.now() });
    } catch {
      // Ignore
    }
    try {
      await browser.runtime.sendMessage({ type: 'RECEIVED_FILES_CHANGED' });
    } catch {
      // No extension page listening
    }
  }

  async getState(): Promise<BridgeSessionState> {
    const lock = await getVaultLockStatus();
    if (lock.locked) {
      return {
        ...this.state,
        bridgeUrl: '',
        connectionState: 'idle',
        peerConnected: false,
        lastError: 'Vault is locked. Unlock FillIt to receive files.',
      };
    }
    const creds = await this.ensureCredentials(false);
    const config = await getBridgeConfig();
    const target = this.resolveTarget(config, creds);
    return {
      ...this.state,
      sessionId: creds.sessionId,
      keyBase64: creds.keyBase64,
      relayUrl: target.qrRelayUrl,
      bridgeUrl: target.bridgeUrl,
      transportMode: target.transportMode,
    };
  }

  private async resolveConnectRelayUrl(target: ReturnType<BackgroundBridgeManager['resolveTarget']>): Promise<string> {
    if (target.transportMode !== 'lan' || !target.connectRelayUrl) return target.connectRelayUrl;
    try {
      const parsed = new URL(target.connectRelayUrl);
      if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') return target.connectRelayUrl;
      if (!isPrivateLanHostname(parsed.hostname)) return target.connectRelayUrl;
      const loopback = `${parsed.protocol}//127.0.0.1${parsed.port ? `:${parsed.port}` : ''}`;
      const cached = this.localHealthCache.get(loopback);
      if (cached && Date.now() - cached.checkedAt < 30_000) {
        return cached.isLocal ? loopback : target.connectRelayUrl;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      try {
        const res = await fetch(`${loopback}/health`, { signal: controller.signal });
        const ok = res.ok;
        this.localHealthCache.set(loopback, { isLocal: ok, checkedAt: Date.now() });
        return ok ? loopback : target.connectRelayUrl;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return target.connectRelayUrl;
    }
  }

  async ensureStarted(forceReconnect = false): Promise<BridgeSessionState> {
    const lock = await getVaultLockStatus();
    if (lock.locked) {
      this.disconnectTransport();
      return this.publishState({
        bridgeUrl: '',
        connectionState: 'idle',
        peerConnected: false,
        lastError: 'Vault is locked. Unlock FillIt to receive files.',
      });
    }
    const epoch = ++this.startEpoch;
    const creds = await this.ensureCredentials(false);
    const config = await getBridgeConfig();
    const target = await this.resolveTargetAsync(config, creds);
    const connectRelayUrl = await this.resolveConnectRelayUrl(target);
    if (epoch !== this.startEpoch) return this.state;

    if (!connectRelayUrl) {
      this.disconnectTransport();
      return this.publishState({
        sessionId: creds.sessionId,
        keyBase64: creds.keyBase64,
        relayUrl: '',
        bridgeUrl: '',
        transportMode: 'unconfigured',
        connectionState: 'error',
        peerConnected: false,
        lastError: 'Start same-Wi-Fi relay (npm run relay or npm run dev:lan) and ensure both devices are on the same network.',
      });
    }

    const needsRestart = forceReconnect || !this.started || this.activeConnectionUrl !== connectRelayUrl;
    if (!needsRestart && (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING || this.useHttpFallback)) {
      return this.publishState({
        sessionId: creds.sessionId,
        keyBase64: creds.keyBase64,
        relayUrl: target.qrRelayUrl,
        bridgeUrl: target.bridgeUrl,
        transportMode: target.transportMode,
      });
    }

    this.disconnectTransport();
    this.started = true;
    this.activeConnectionUrl = connectRelayUrl;
    this.reconnectAttempts = 0;
    this.useHttpFallback = false;
    this.pollSeq = 0;

    await this.publishState({
      sessionId: creds.sessionId,
      keyBase64: creds.keyBase64,
      relayUrl: target.qrRelayUrl,
      bridgeUrl: target.bridgeUrl,
      transportMode: target.transportMode,
      connectionState: 'connecting',
      peerConnected: false,
      transferProgress: 0,
      activeFileName: '',
      lastError: '',
    });

    this.connectWebSocket(creds.sessionId, connectRelayUrl);
    return this.state;
  }

  async resetSession(): Promise<BridgeSessionState> {
    this.disconnectTransport();
    this.transfers.clear();
    this.orphanChunks.clear();
    await this.ensureCredentials(true);
    this.started = false;
    return this.ensureStarted(true);
  }

  private disconnectTransport(): void {
    this.started = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.onopen = null;
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
  }

  private connectWebSocket(sessionId: string, relayUrl: string): void {
    if (!this.started) return;
    if (typeof WebSocket === 'undefined') {
      this.startHttpPoll(sessionId, relayUrl);
      return;
    }

    const wsUrl = toWebSocketUrl(
      relayUrl,
      `/api/bridge/${encodeURIComponent(sessionId)}/ws?role=receiver&clientId=${encodeURIComponent(this.clientId)}`,
    );

    let opened = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      void this.publishState({
        connectionState: 'error',
        lastError: err instanceof Error ? err.message : 'Could not open WebSocket to relay.',
      });
      this.startHttpPoll(sessionId, relayUrl);
      return;
    }

    this.ws = ws;
    const openTimeout = setTimeout(() => {
      if (!opened && this.started) {
        try { ws.close(); } catch { /* ignore */ }
        this.startHttpPoll(sessionId, relayUrl);
      }
    }, 5000);

    ws.onopen = () => {
      if (!this.started || this.ws !== ws) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      opened = true;
      clearTimeout(openTimeout);
      this.reconnectAttempts = 0;
      this.useHttpFallback = false;
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
        this.pollTimer = null;
      }
      ws.send(JSON.stringify({ type: 'hello', role: 'receiver', clientId: this.clientId }));
      void this.publishState({
        connectionState: this.state.peerConnected ? 'peer_connected' : 'waiting',
        lastError: '',
      });
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 20_000);
    };

    ws.onmessage = (event) => {
      if (!this.started || this.ws !== ws) return;
      if (typeof event.data === 'string') {
        void this.handleControlMessage(sessionId, relayUrl, event.data);
      } else if (event.data instanceof ArrayBuffer) {
        void this.handleBinaryFrame(sessionId, relayUrl, new Uint8Array(event.data));
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => this.handleBinaryFrame(sessionId, relayUrl, new Uint8Array(buf)));
      }
    };

    ws.onerror = () => {
      if (!this.started || this.ws !== ws) return;
      if (!opened) {
        clearTimeout(openTimeout);
      }
    };

    ws.onclose = () => {
      clearTimeout(openTimeout);
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.started || this.ws !== ws || this.useHttpFallback) return;
      this.reconnectAttempts++;
      if (this.reconnectAttempts === 2) {
        // Test HTTP poll fallback if WS keeps failing
        this.startHttpPoll(sessionId, relayUrl);
        return;
      }
      const delay = Math.min(10_000, 1000 * Math.pow(2, Math.min(4, this.reconnectAttempts - 1)));
      void this.publishState({
        connectionState: 'reconnecting',
        peerConnected: false,
        lastError: `Reconnecting to relay…`,
      });
      this.reconnectTimer = setTimeout(() => this.connectWebSocket(sessionId, relayUrl), delay);
    };
  }

  private startHttpPoll(sessionId: string, relayUrl: string): void {
    if (!this.started || this.useHttpFallback) return;
    this.useHttpFallback = true;
    void this.sendControl(sessionId, relayUrl, { type: 'hello', role: 'receiver', clientId: this.clientId }).catch(() => {});
    void this.publishState({
      connectionState: this.state.peerConnected ? 'peer_connected' : 'waiting',
      lastError: '',
    });

    const tick = async () => {
      if (!this.started || !this.useHttpFallback) return;
      const controller = new AbortController();
      this.pollAbort = controller;
      const timeoutId = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(
          `${relayUrl}/api/bridge/${encodeURIComponent(sessionId)}/poll?role=receiver&after=${this.pollSeq}&wait=10000`,
          { signal: controller.signal },
        );
        if (res.ok) {
          const data = await res.json() as {
            nextSeq?: number;
            peerConnected?: boolean;
            messages?: Array<{ kind: 'text' | 'binary'; payload: string }>;
          };
          if (typeof data.nextSeq === 'number') this.pollSeq = data.nextSeq;
          if (typeof data.peerConnected === 'boolean') {
            const nextConn: BridgeConnectionState = data.peerConnected ? 'peer_connected' : 'waiting';
            if (this.state.peerConnected !== data.peerConnected || this.state.connectionState === 'connecting' || this.state.connectionState === 'error') {
              await this.publishState({
                peerConnected: data.peerConnected,
                connectionState: this.state.connectionState === 'receiving' ? 'receiving' : nextConn,
                lastError: '',
              });
            }
          }
          for (const item of data.messages ?? []) {
            if (item.kind === 'text') {
              await this.handleControlMessage(sessionId, relayUrl, item.payload);
            } else if (item.kind === 'binary') {
              await this.handleBinaryFrame(sessionId, relayUrl, base64ToBytes(item.payload));
            }
          }
        } else {
          await this.publishState({
            connectionState: 'reconnecting',
            lastError: `Relay returned HTTP ${res.status}`,
          });
        }
      } catch (err) {
        if (!this.started || (err instanceof DOMException && err.name === 'AbortError')) return;
        await this.publishState({
          connectionState: 'reconnecting',
          lastError: err instanceof Error ? err.message : 'Could not reach bridge relay.',
        });
      } finally {
        clearTimeout(timeoutId);
        if (this.pollAbort === controller) this.pollAbort = null;
        if (this.started && this.useHttpFallback) {
          this.pollTimer = setTimeout(() => void tick(), 400);
        }
      }
    };
    void tick();
  }

  private async sendControl(sessionId: string, relayUrl: string, payload: Record<string, unknown>): Promise<void> {
    if (!this.useHttpFallback && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
      return;
    }
    await fetch(
      `${relayUrl}/api/bridge/${encodeURIComponent(sessionId)}/message?role=receiver`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
  }

  private cleanupStaleTransfers(): void {
    const cutoff = Date.now() - STALE_TRANSFER_MS;
    for (const [id, transfer] of this.transfers) {
      if (transfer.updatedAt < cutoff) this.transfers.delete(id);
    }
    for (const [id, bucket] of this.orphanChunks) {
      if (bucket.updatedAt < cutoff) this.orphanChunks.delete(id);
    }
  }

  private async handleControlMessage(sessionId: string, relayUrl: string, raw: string): Promise<void> {
    this.cleanupStaleTransfers();
    let msg: {
      type?: string;
      role?: string;
      connected?: boolean;
      transferId?: string;
      encryptedB64?: string;
    };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'peer_status' && msg.role === 'sender') {
      const connected = Boolean(msg.connected);
      await this.publishState({
        peerConnected: connected,
        connectionState: connected ? 'peer_connected' : 'waiting',
        lastError: '',
      });
      return;
    }

    if (msg.type === 'transfer_manifest' && msg.transferId && msg.encryptedB64 && this.rawKey) {
      try {
        const manifest = await decryptManifest(msg.encryptedB64, msg.transferId, this.rawKey);
        const chunks: Array<Uint8Array | null> = new Array(manifest.totalChunks).fill(null);
        let receivedCount = 0;

        const orphans = this.orphanChunks.get(manifest.transferId);
        if (orphans) {
          for (const item of orphans.items) {
            if (item.chunkIndex < manifest.totalChunks && !chunks[item.chunkIndex]) {
              chunks[item.chunkIndex] = item.plaintext;
              receivedCount++;
            }
          }
          this.orphanChunks.delete(manifest.transferId);
        }

        const transfer: PendingTransfer = {
          manifest,
          chunks,
          receivedCount,
          updatedAt: Date.now(),
        };
        this.transfers.set(manifest.transferId, transfer);

        await this.publishState({
          connectionState: 'receiving',
          peerConnected: true,
          activeFileName: manifest.name,
          transferProgress: Math.round((receivedCount / manifest.totalChunks) * 100),
          lastError: '',
        });

        if (receivedCount === manifest.totalChunks) {
          await this.finalizeTransfer(sessionId, relayUrl, transfer);
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Failed to decrypt transfer metadata.';
        await this.sendControl(sessionId, relayUrl, {
          type: 'transfer_ack',
          transferId: msg.transferId,
          status: 'error',
          error: errorMessage,
        }).catch(() => {});
        await this.publishState({
          connectionState: this.state.peerConnected ? 'peer_connected' : 'waiting',
          lastError: errorMessage,
        });
      }
    }
  }

  private async handleBinaryFrame(sessionId: string, relayUrl: string, bytes: Uint8Array): Promise<void> {
    if (!this.rawKey) return;
    this.cleanupStaleTransfers();
    let decoded;
    try {
      decoded = await decodeChunkFrame(bytes, this.rawKey);
    } catch (err) {
      await this.publishState({
        lastError: err instanceof Error ? err.message : 'Failed to decrypt incoming chunk.',
      });
      return;
    }

    const transfer = this.transfers.get(decoded.transferId);
    if (!transfer) {
      const bucket = this.orphanChunks.get(decoded.transferId) ?? { updatedAt: Date.now(), items: [] };
      if (bucket.items.length < MAX_ORPHAN_CHUNKS_PER_TRANSFER) {
        bucket.updatedAt = Date.now();
        bucket.items.push({
          chunkIndex: decoded.chunkIndex,
          totalChunks: decoded.totalChunks,
          plaintext: decoded.plaintext,
        });
        this.orphanChunks.set(decoded.transferId, bucket);
      }
      return;
    }

    if (decoded.totalChunks !== transfer.manifest.totalChunks || decoded.chunkIndex >= transfer.manifest.totalChunks) {
      return;
    }
    if (!transfer.chunks[decoded.chunkIndex]) {
      transfer.chunks[decoded.chunkIndex] = decoded.plaintext;
      transfer.receivedCount++;
      transfer.updatedAt = Date.now();
    }

    const pct = Math.round((transfer.receivedCount / transfer.manifest.totalChunks) * 100);
    if (
      pct !== this.state.transferProgress ||
      this.state.connectionState !== 'receiving' ||
      this.state.activeFileName !== transfer.manifest.name
    ) {
      await this.publishState({
        connectionState: 'receiving',
        peerConnected: true,
        activeFileName: transfer.manifest.name,
        transferProgress: pct,
      });
    }

    if (transfer.receivedCount === transfer.manifest.totalChunks) {
      await this.finalizeTransfer(sessionId, relayUrl, transfer);
    }
  }

  private async finalizeTransfer(sessionId: string, relayUrl: string, transfer: PendingTransfer): Promise<void> {
    this.transfers.delete(transfer.manifest.transferId);
    const parts = transfer.chunks.map((c) => (c ?? new Uint8Array(0)) as Uint8Array<ArrayBuffer>);
    const blob = new Blob(parts, { type: transfer.manifest.mimeType || 'application/octet-stream' });

    try {
      const saved = await saveReceivedFileBlob({
        transferId: transfer.manifest.transferId,
        name: transfer.manifest.name,
        mimeType: transfer.manifest.mimeType,
        lastModified: transfer.manifest.lastModified,
        blob,
      });

      await this.sendControl(sessionId, relayUrl, {
        type: 'transfer_ack',
        transferId: transfer.manifest.transferId,
        status: 'received',
      }).catch(() => {});

      const config = await getBridgeConfig();
      if (config.autoDownload) {
        await this.triggerBrowserDownload(blob, saved.name, saved.mimeType, saved.id);
      }

      await this.publishState({
        connectionState: this.state.peerConnected ? 'peer_connected' : 'waiting',
        transferProgress: 100,
        activeFileName: saved.name,
        lastError: '',
      });
      await this.notifyFilesChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to store received file.';
      await this.sendControl(sessionId, relayUrl, {
        type: 'transfer_ack',
        transferId: transfer.manifest.transferId,
        status: 'error',
        error: msg,
      }).catch(() => {});
      await this.publishState({
        connectionState: this.state.peerConnected ? 'peer_connected' : 'waiting',
        lastError: msg,
      });
    }
  }

  private async createOffscreenBlobUrl(fileId: string): Promise<string | null> {
    const chromeOffscreen = (globalThis as {
      chrome?: {
        offscreen?: {
          hasDocument?: () => Promise<boolean>;
          createDocument?: (opts: { url: string; reasons: string[]; justification: string }) => Promise<void>;
        };
      };
    }).chrome?.offscreen;
    if (!chromeOffscreen?.createDocument) return null;
    const offscreenUrl = browser.runtime.getURL('/offscreen.html' as '/vault.html');
    const alreadyOpen = chromeOffscreen.hasDocument ? await chromeOffscreen.hasDocument().catch(() => false) : false;
    if (!alreadyOpen) {
      await chromeOffscreen.createDocument({
        url: offscreenUrl,
        reasons: ['BLOBS'],
        justification: 'Create a Blob URL to download received files larger than 1.4 MB in Manifest V3.',
      });
    }
    const result = await browser.runtime.sendMessage({
      type: 'OFFSCREEN_CREATE_BLOB_URL',
      fileId,
    }) as { url?: string } | null;
    return result?.url ?? null;
  }

  private async triggerBrowserDownload(
    blob: Blob,
    filename: string,
    mimeType: string,
    fileId?: string,
  ): Promise<void> {
    try {
      if (typeof browser === 'undefined' || !browser.downloads?.download) return;
      const safeFilename = sanitizeDownloadFilename(filename);

      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const objectUrl = URL.createObjectURL(blob);
        try {
          await browser.downloads.download({
            url: objectUrl,
            filename: safeFilename,
            saveAs: false,
          });
        } finally {
          setTimeout(() => URL.revokeObjectURL(objectUrl), 120_000);
        }
        return;
      }

      if (blob.size <= 1_400_000) {
        const dataUrl = await blobToDataUrl(blob, mimeType);
        await browser.downloads.download({
          url: dataUrl,
          filename: safeFilename,
          saveAs: false,
        });
        return;
      }

      if (fileId) {
        const offscreenUrl = await this.createOffscreenBlobUrl(fileId);
        if (offscreenUrl) {
          await browser.downloads.download({
            url: offscreenUrl,
            filename: safeFilename,
            saveAs: false,
          });
          return;
        }
      }

      const fallbackDataUrl = await blobToDataUrl(blob, mimeType);
      await browser.downloads.download({
        url: fallbackDataUrl,
        filename: safeFilename,
        saveAs: false,
      });
    } catch (err) {
      await this.publishState({
        lastError: `Auto-download failed (${err instanceof Error ? err.message : 'browser rejected download'}). Use the Download button in Received Files.`,
      });
    }
  }

  async handleVaultLocked(): Promise<void> {
    this.disconnectTransport();
    this.transfers.clear();
    this.orphanChunks.clear();
    await this.publishState({
      bridgeUrl: '',
      connectionState: 'idle',
      peerConnected: false,
      transferProgress: 0,
      activeFileName: '',
      lastError: 'Vault is locked. Unlock FillIt to receive files.',
    });
  }

  async handleRuntimeMessage(message: RuntimeMessage): Promise<unknown> {
    switch (message.type) {
      case 'GET_BRIDGE_STATE':
        return this.getState();

      case 'START_BRIDGE_SESSION':
        return this.ensureStarted(false);

      case 'RESET_BRIDGE_SESSION':
        return this.resetSession();

      case 'GET_BRIDGE_CONFIG':
        return getBridgeConfig();

      case 'SET_BRIDGE_CONFIG': {
        const next = await setBridgeConfig(message.bridgeConfig ?? {});
        const lock = await getVaultLockStatus();
        if (!lock.locked && (this.started || next.lanRelayUrl)) {
          await this.ensureStarted(false);
        } else {
          const updatedState = await this.getState();
          await this.publishState(updatedState);
        }
        return next;
      }

      case 'LIST_BRIDGE_FILES': {
        if ((await getVaultLockStatus()).locked) {
          return { vaultFiles: [], receivedFiles: [] };
        }
        const [vaultFiles, receivedFiles] = await Promise.all([
          listVaultFilesMeta(),
          listReceivedFilesMeta(),
        ]);
        return { vaultFiles, receivedFiles };
      }

      case 'GET_BRIDGE_FILE_DATA': {
        if (!message.fileId || (await getVaultLockStatus()).locked) return null;
        return message.fileSource === 'received'
          ? serializeReceivedFileForMessage(message.fileId)
          : serializeVaultFileForMessage(message.fileId);
      }

      case 'DELETE_RECEIVED_FILE': {
        if (message.fileId) {
          await deleteReceivedFile(message.fileId);
          await this.notifyFilesChanged();
        }
        return { ok: true };
      }

      case 'SAVE_RECEIVED_TO_VAULT': {
        if (!message.fileId) return null;
        const vaultMeta = await copyReceivedFileToVault(message.fileId);
        await this.notifyFilesChanged();
        return vaultMeta;
      }

      case 'DOWNLOAD_RECEIVED_FILE': {
        if (!message.fileId) return { ok: false };
        const rec = await getReceivedFileRecord(message.fileId);
        if (!rec) return { ok: false };
        await this.triggerBrowserDownload(rec.blob, rec.name, rec.mimeType, rec.id);
        return { ok: true };
      }

      case 'SAVE_VAULT_FILE': {
        if (!message.filePayload) return null;
        const bytes = base64ToBytes(message.filePayload.base64);
        const blob = new Blob([new Uint8Array(bytes)], { type: message.filePayload.mimeType });
        const meta = await saveVaultFileBlob({
          id: message.filePayload.id,
          name: message.filePayload.name,
          mimeType: message.filePayload.mimeType,
          category: message.filePayload.category,
          blob,
        });
        await this.notifyFilesChanged();
        return meta;
      }

      case 'DELETE_VAULT_FILE': {
        if (message.fileId) {
          await deleteVaultFile(message.fileId);
          await this.notifyFilesChanged();
        }
        return { ok: true };
      }

      case 'NOTIFY_FILES_CHANGED': {
        await this.notifyFilesChanged();
        return { ok: true };
      }

      default:
        return undefined;
    }
  }
}
