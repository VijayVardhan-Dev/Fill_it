import { createUuid } from './aesGcm.ts';
import {
  BRIDGE_CHUNK_SIZE,
  encodeChunkFrame,
  encryptManifest,
  toWebSocketUrl,
  type TransferManifest,
} from './pipeBridge.ts';

export type SenderConnectionState = 'connecting' | 'waiting_for_laptop' | 'connected' | 'reconnecting' | 'http_fallback' | 'closed';

export interface BridgeSenderCallbacks {
  onConnectionChange?(state: SenderConnectionState, peerConnected: boolean): void;
  onError?(message: string): void;
}

interface PendingAck {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class BridgeSenderClient {
  private readonly relayUrl: string;
  private readonly sessionId: string;
  private readonly rawKey: Uint8Array;
  private readonly clientId: string;
  private readonly callbacks: BridgeSenderCallbacks;

  private ws: WebSocket | null = null;
  private closed = false;
  private peerConnected = false;
  private state: SenderConnectionState = 'connecting';
  private useHttpFallback = false;
  private pollSeq = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private pollAbort: AbortController | null = null;
  private pendingAcks = new Map<string, PendingAck>();
  private readyResolvers: Array<() => void> = [];

  constructor(params: {
    relayUrl: string;
    sessionId: string;
    rawKey: Uint8Array;
    callbacks?: BridgeSenderCallbacks;
  }) {
    this.relayUrl = params.relayUrl.replace(/\/+$/, '');
    this.sessionId = params.sessionId;
    this.rawKey = params.rawKey;
    this.clientId = createUuid();
    this.callbacks = params.callbacks ?? {};
  }

  private resolveReady(): void {
    const resolvers = this.readyResolvers.splice(0);
    for (const r of resolvers) r();
  }

  private waitUntilReady(timeoutMs = 3500): Promise<void> {
    if (this.useHttpFallback || this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.readyResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  start(): void {
    this.closed = false;
    this.connectWebSocket();
  }

  close(): void {
    this.closed = true;
    this.setState('closed', false);
    this.resolveReady();
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.openTimer) clearTimeout(this.openTimer);
    this.pingTimer = null;
    this.pollTimer = null;
    this.reconnectTimer = null;
    this.openTimer = null;
    this.pollAbort?.abort();
    this.pollAbort = null;
    try {
      this.ws?.close();
    } catch {
      // Ignore
    }
    this.ws = null;
    for (const [, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Bridge sender closed.'));
    }
    this.pendingAcks.clear();
  }

  private setState(state: SenderConnectionState, peerConnected = this.peerConnected): void {
    this.state = state;
    this.peerConnected = peerConnected;
    this.callbacks.onConnectionChange?.(state, peerConnected);
  }

  private handleControlMessage(raw: string): void {
    try {
      const msg = JSON.parse(raw) as {
        type?: string;
        role?: string;
        connected?: boolean;
        transferId?: string;
        status?: string;
        error?: string;
      };
      if (msg.type === 'peer_status' && msg.role === 'receiver') {
        const connected = Boolean(msg.connected);
        this.setState(connected ? 'connected' : (this.useHttpFallback ? 'http_fallback' : 'waiting_for_laptop'), connected);
      } else if (msg.type === 'transfer_ack' && msg.transferId) {
        const pending = this.pendingAcks.get(msg.transferId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(msg.transferId);
          if (msg.status === 'error') {
            pending.reject(new Error(msg.error || 'Laptop failed to decrypt this file.'));
          } else {
            pending.resolve();
          }
        }
      }
    } catch {
      // Ignore malformed messages
    }
  }

  private connectWebSocket(): void {
    if (this.closed) return;
    if (typeof WebSocket === 'undefined') {
      this.startHttpFallback();
      return;
    }

    this.setState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting', this.peerConnected);
    const wsUrl = toWebSocketUrl(
      this.relayUrl,
      `/api/bridge/${encodeURIComponent(this.sessionId)}/ws?role=sender&clientId=${encodeURIComponent(this.clientId)}`,
    );

    let opened = false;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const openTimeout = setTimeout(() => {
      if (!opened && !this.closed) {
        try { ws.close(); } catch { /* ignore */ }
        this.startHttpFallback();
      }
    }, 4500);
    this.openTimer = openTimeout;

    ws.onopen = () => {
      if (this.closed || this.ws !== ws) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      opened = true;
      clearTimeout(openTimeout);
      if (this.openTimer === openTimeout) this.openTimer = null;
      this.useHttpFallback = false;
      this.reconnectAttempts = 0;
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
        this.pollTimer = null;
      }
      ws.send(JSON.stringify({ type: 'hello', role: 'sender', clientId: this.clientId }));
      this.setState(this.peerConnected ? 'connected' : 'waiting_for_laptop', this.peerConnected);
      this.resolveReady();

      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'ping' }));
        }
      }, 20_000);
      (this.pingTimer as unknown as { unref?: () => void })?.unref?.();
    };

    ws.onmessage = (event) => {
      if (this.closed || this.ws !== ws) return;
      if (typeof event.data === 'string') {
        this.handleControlMessage(event.data);
      }
    };

    ws.onerror = () => {
      if (this.closed || this.ws !== ws) return;
      if (!opened) {
        clearTimeout(openTimeout);
        this.startHttpFallback();
      }
    };

    ws.onclose = () => {
      clearTimeout(openTimeout);
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.closed || this.ws !== ws || this.useHttpFallback) return;
      this.reconnectAttempts++;
      if (this.reconnectAttempts >= 3) {
        this.startHttpFallback();
        return;
      }
      this.setState('reconnecting', false);
      const delay = Math.min(5000, 800 * this.reconnectAttempts);
      this.reconnectTimer = setTimeout(() => this.connectWebSocket(), delay);
    };
  }

  private startHttpFallback(): void {
    if (this.closed || this.useHttpFallback) return;
    this.useHttpFallback = true;
    this.setState(this.peerConnected ? 'connected' : 'http_fallback', this.peerConnected);
    this.resolveReady();
    void this.sendControlViaHttp({ type: 'hello', role: 'sender', clientId: this.clientId }).catch(() => {});
    this.schedulePoll();
  }

  private schedulePoll(): void {
    if (this.closed || !this.useHttpFallback) return;
    this.pollTimer = setTimeout(async () => {
      const controller = new AbortController();
      this.pollAbort = controller;
      try {
        const res = await fetch(
          `${this.relayUrl}/api/bridge/${encodeURIComponent(this.sessionId)}/poll?role=sender&after=${this.pollSeq}&wait=8000`,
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
            this.setState(data.peerConnected ? 'connected' : 'http_fallback', data.peerConnected);
          }
          for (const item of data.messages ?? []) {
            if (item.kind === 'text') this.handleControlMessage(item.payload);
          }
        }
      } catch {
        // Keep polling on transient errors
      } finally {
        this.schedulePoll();
      }
    }, 500);
  }

  private async sendControlViaHttp(payload: Record<string, unknown>): Promise<void> {
    const res = await fetch(
      `${this.relayUrl}/api/bridge/${encodeURIComponent(this.sessionId)}/message?role=sender`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new Error(`Relay message failed (${res.status}).`);
    }
  }

  private static toExactBuffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
      return bytes.buffer;
    }
    return bytes.slice().buffer;
  }

  private async sendBinaryViaHttp(bytes: Uint8Array): Promise<void> {
    const res = await fetch(
      `${this.relayUrl}/api/bridge/${encodeURIComponent(this.sessionId)}/chunk?role=sender`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: BridgeSenderClient.toExactBuffer(bytes),
      },
    );
    if (!res.ok) {
      throw new Error(`Relay chunk upload failed (${res.status}).`);
    }
  }

  private async sendControl(payload: Record<string, unknown>): Promise<void> {
    if (!this.useHttpFallback && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
        return;
      } catch {
        // Fall through to HTTP relay if WebSocket closed mid-send
      }
    }
    await this.sendControlViaHttp(payload);
  }

  private async sendBinary(frame: Uint8Array): Promise<void> {
    if (!this.useHttpFallback && this.ws?.readyState === WebSocket.OPEN) {
      while (this.ws.bufferedAmount > 2 * 1024 * 1024) {
        await new Promise((r) => setTimeout(r, 25));
        if (this.ws.readyState !== WebSocket.OPEN || this.closed) break;
      }
      if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(BridgeSenderClient.toExactBuffer(frame));
          return;
        } catch {
          // Fall through to HTTP chunk upload
        }
      }
    }
    await this.sendBinaryViaHttp(frame);
  }

  async sendFile(file: File, onProgress?: (percent: number) => void): Promise<void> {
    await this.waitUntilReady();
    const transferId = createUuid();
    const totalChunks = Math.max(1, Math.ceil(file.size / BRIDGE_CHUNK_SIZE));
    const manifest: TransferManifest = {
      transferId,
      name: file.name || `file-${Date.now()}`,
      mimeType: file.type || 'application/octet-stream',
      size: file.size,
      lastModified: file.lastModified || Date.now(),
      totalChunks,
      chunkSize: BRIDGE_CHUNK_SIZE,
    };

    const encryptedB64 = await encryptManifest(manifest, this.rawKey);
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    const ackPromise = new Promise<void>((resolve, reject) => {
      // Placeholder timer replaced once all chunks finish uploading so large files on
      // slower cellular links never time out while actively sending chunks.
      const timer = setTimeout(() => {
        this.pendingAcks.delete(transferId);
        reject(new Error('Laptop did not confirm receipt in time. Check that FillIt is open on your laptop.'));
      }, 300_000);
      ackTimer = timer;
      this.pendingAcks.set(transferId, { resolve, reject, timer });
    });

    try {
      await this.sendControl({
        type: 'transfer_manifest',
        transferId,
        encryptedB64,
      });

      for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        if (this.closed) throw new Error('Bridge sender closed.');
        const start = chunkIndex * BRIDGE_CHUNK_SIZE;
        const end = Math.min(file.size, start + BRIDGE_CHUNK_SIZE);
        const slice = file.size === 0
          ? new Uint8Array(0)
          : new Uint8Array(await file.slice(start, end).arrayBuffer());
        const frame = await encodeChunkFrame(transferId, chunkIndex, totalChunks, slice, this.rawKey);
        await this.sendBinary(frame);
        onProgress?.(Math.round(((chunkIndex + 1) / totalChunks) * 95));
      }

      // Now that all chunks are uploaded, wait up to 25s for the laptop ACK.
      const pending = this.pendingAcks.get(transferId);
      if (pending) {
        if (ackTimer) clearTimeout(ackTimer);
        pending.timer = setTimeout(() => {
          this.pendingAcks.delete(transferId);
          pending.reject(new Error('Laptop did not confirm receipt in time. Check that FillIt is open on your laptop.'));
        }, 25_000);
      }

      await ackPromise;
      onProgress?.(100);
    } catch (error) {
      const pending = this.pendingAcks.get(transferId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAcks.delete(transferId);
      }
      throw error;
    }
  }
}
