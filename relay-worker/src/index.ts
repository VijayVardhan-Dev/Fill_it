import { STANDALONE_BRIDGE_HTML } from './bridgeHtml';

export interface Env {
  BRIDGE_SESSIONS: DurableObjectNamespace;
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-FillIt-Role, X-FillIt-Client-Id, X-FillIt-Transfer-Id',
  'Cache-Control': 'no-store',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

interface BufferedEvent {
  seq: number;
  targetRole: 'receiver' | 'sender';
  kind: 'text' | 'binary';
  payload: string | ArrayBuffer;
  byteSize: number;
  deliveredViaWs: boolean;
  transferId: string | null;
}

const textDecoder = new TextDecoder();

function extractTransferIdFromEvent(kind: 'text' | 'binary', payload: string | ArrayBuffer): string | null {
  if (kind === 'text' && typeof payload === 'string') {
    if (!payload.includes('"transfer_manifest"')) return null;
    try {
      const parsed = JSON.parse(payload) as { transferId?: string };
      return typeof parsed?.transferId === 'string' ? parsed.transferId : null;
    } catch {
      return null;
    }
  }
  if (kind === 'binary' && payload instanceof ArrayBuffer && payload.byteLength >= 40) {
    const bytes = new Uint8Array(payload);
    if (bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x43 && bytes[3] === 0x31) {
      return textDecoder.decode(bytes.subarray(4, 40));
    }
  }
  return null;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export class BridgeSessionDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private receivers = new Set<WebSocket>();
  private senders = new Set<WebSocket>();
  private lastHttpSeen: Record<'receiver' | 'sender', number> = { receiver: 0, sender: 0 };
  private seq = 0;
  private queueBytes = 0;
  private lastAlarmAt = 0;
  private events: BufferedEvent[] = [];
  private waiters = new Set<{ role: 'receiver' | 'sender'; resolve: () => void }>();

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  private isRoleConnected(role: 'receiver' | 'sender'): boolean {
    const sockets = role === 'receiver' ? this.receivers : this.senders;
    if (sockets.size > 0) return true;
    return Date.now() - this.lastHttpSeen[role] < 15_000;
  }

  private pushEvent(
    targetRole: 'receiver' | 'sender',
    kind: 'text' | 'binary',
    payload: string | ArrayBuffer,
    deliveredViaWs = false,
  ): void {
    const byteSize = typeof payload === 'string' ? payload.length : payload.byteLength;
    this.events.push({
      seq: ++this.seq,
      targetRole,
      kind,
      payload,
      byteSize,
      deliveredViaWs,
      transferId: extractTransferIdFromEvent(kind, payload),
    });
    this.queueBytes += byteSize;

    while (this.events.length > 200 || this.queueBytes > 24 * 1024 * 1024) {
      const removed = this.events.shift();
      if (!removed) break;
      this.queueBytes -= removed.byteSize;
    }

    for (const waiter of Array.from(this.waiters)) {
      if (waiter.role === targetRole) {
        this.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  private pruneTransferEvents(transferId: string): void {
    if (!transferId) return;
    let remainingBytes = 0;
    const kept: BufferedEvent[] = [];
    for (const ev of this.events) {
      if (ev.transferId === transferId) continue;
      kept.push(ev);
      remainingBytes += ev.byteSize;
    }
    this.events = kept;
    this.queueBytes = remainingBytes;
  }

  private notifyPeerStatus(changedRole: 'receiver' | 'sender'): void {
    const targetRole = changedRole === 'receiver' ? 'sender' : 'receiver';
    const connected = this.isRoleConnected(changedRole);
    const msg = JSON.stringify({ type: 'peer_status', role: changedRole, connected });
    const targets = targetRole === 'receiver' ? this.receivers : this.senders;
    let sentWs = false;
    for (const peer of targets) {
      try {
        peer.send(msg);
        sentWs = true;
      } catch { /* ignore */ }
    }
    this.pushEvent(targetRole, 'text', msg, sentWs);
  }

  private relayMessage(fromRole: 'receiver' | 'sender', kind: 'text' | 'binary', payload: string | ArrayBuffer): void {
    const targetRole = fromRole === 'sender' ? 'receiver' : 'sender';
    const targets = targetRole === 'receiver' ? this.receivers : this.senders;
    let sentWs = false;
    for (const peer of targets) {
      try {
        peer.send(payload);
        sentWs = true;
      } catch { /* ignore */ }
    }
    this.pushEvent(targetRole, kind, payload, sentWs);
  }

  async alarm(): Promise<void> {
    if (this.receivers.size === 0 && this.senders.size === 0) {
      this.events = [];
      this.queueBytes = 0;
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const now = Date.now();
    if (now - this.lastAlarmAt > 60_000) {
      this.lastAlarmAt = now;
      await this.ctx.storage.setAlarm(now + 30 * 60_000);
    }

    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/bridge\/[^/]+\/(ws|message|chunk|poll|status)$/);
    if (!match) {
      return jsonResponse({ error: 'Not found' }, 404);
    }

    const action = match[1];
    const role: 'receiver' | 'sender' = url.searchParams.get('role') === 'receiver' ? 'receiver' : 'sender';
    const peerRole: 'receiver' | 'sender' = role === 'receiver' ? 'sender' : 'receiver';

    if (action === 'ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse({ error: 'Expected WebSocket upgrade' }, 426);
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const bucket = role === 'receiver' ? this.receivers : this.senders;
      bucket.add(server);

      server.send(JSON.stringify({
        type: 'peer_status',
        role: peerRole,
        connected: this.isRoleConnected(peerRole),
      }));
      this.notifyPeerStatus(role);

      for (const ev of this.events) {
        if (ev.targetRole !== role || ev.deliveredViaWs) continue;
        if (role === 'receiver' && (ev.kind === 'binary' || (typeof ev.payload === 'string' && ev.payload.includes('"transfer_manifest"')))) {
          try {
            server.send(ev.payload);
            ev.deliveredViaWs = true;
          } catch { /* ignore */ }
        } else if (role === 'sender' && typeof ev.payload === 'string' && ev.payload.includes('"transfer_ack"')) {
          try {
            server.send(ev.payload);
            ev.deliveredViaWs = true;
          } catch { /* ignore */ }
        }
      }

      server.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          try {
            const parsed = JSON.parse(event.data) as { type?: string; transferId?: string };
            if (parsed?.type === 'ping') {
              server.send(JSON.stringify({ type: 'pong' }));
              return;
            }
            if (parsed?.type === 'hello') {
              server.send(JSON.stringify({
                type: 'peer_status',
                role: peerRole,
                connected: this.isRoleConnected(peerRole),
              }));
              this.notifyPeerStatus(role);
              return;
            }
            if (parsed?.type === 'transfer_ack' && typeof parsed.transferId === 'string') {
              this.pruneTransferEvents(parsed.transferId);
            }
          } catch {
            // Relay opaque text
          }
          this.relayMessage(role, 'text', event.data);
        } else if (event.data instanceof ArrayBuffer) {
          this.relayMessage(role, 'binary', event.data);
        } else if (ArrayBuffer.isView(event.data)) {
          const copy = new Uint8Array(event.data.byteLength);
          copy.set(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength));
          this.relayMessage(role, 'binary', copy.buffer);
        }
      });

      const onDisconnect = () => {
        bucket.delete(server);
        this.notifyPeerStatus(role);
      };
      server.addEventListener('close', onDisconnect);
      server.addEventListener('error', onDisconnect);

      return new Response(null, { status: 101, webSocket: client });
    }

    if (action === 'status' && request.method === 'GET') {
      return jsonResponse({
        receiverConnected: this.isRoleConnected('receiver'),
        senderConnected: this.isRoleConnected('sender'),
      });
    }

    if (action === 'message' && request.method === 'POST') {
      const body = await request.text();
      this.lastHttpSeen[role] = Date.now();
      try {
        const parsed = JSON.parse(body) as { type?: string; transferId?: string };
        if (parsed?.type === 'ping') return jsonResponse({ type: 'pong' });
        if (parsed?.type === 'hello') {
          this.notifyPeerStatus(role);
          return jsonResponse({ ok: true, peerConnected: this.isRoleConnected(peerRole) });
        }
        if (parsed?.type === 'transfer_ack' && typeof parsed.transferId === 'string') {
          this.pruneTransferEvents(parsed.transferId);
        }
      } catch {
        // Relay raw body
      }
      this.relayMessage(role, 'text', body);
      return jsonResponse({ ok: true }, 202);
    }

    if (action === 'chunk' && request.method === 'POST') {
      const buffer = await request.arrayBuffer();
      this.lastHttpSeen[role] = Date.now();
      this.relayMessage(role, 'binary', buffer);
      return jsonResponse({ ok: true }, 202);
    }

    if (action === 'poll' && request.method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? '0') || 0;
      const waitMs = Math.min(15_000, Math.max(0, Number(url.searchParams.get('wait') ?? '0') || 0));
      const wasConnected = this.isRoleConnected(role);
      this.lastHttpSeen[role] = Date.now();
      if (!wasConnected) this.notifyPeerStatus(role);

      let matching = this.events.filter((e) => e.targetRole === role && e.seq > after);
      if (matching.length === 0 && waitMs > 0) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          const waiter = { role, resolve: finish };
          const timer = setTimeout(() => {
            this.waiters.delete(waiter);
            finish();
          }, waitMs);
          this.waiters.add(waiter);
        });
        matching = this.events.filter((e) => e.targetRole === role && e.seq > after);
      }

      const nextSeq = matching.length > 0 ? matching[matching.length - 1]!.seq : Math.max(after, this.seq);
      return jsonResponse({
        nextSeq,
        peerConnected: this.isRoleConnected(peerRole),
        messages: matching.map((e) => ({
          seq: e.seq,
          kind: e.kind,
          payload: e.kind === 'text' ? e.payload : arrayBufferToBase64(e.payload as ArrayBuffer),
        })),
      });
    }

    return jsonResponse({ error: 'Method not allowed' }, 405);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return jsonResponse({ ok: true, service: 'fillit-bridge-relay', runtime: 'cloudflare-workers' });
    }

    if (url.pathname === '/' || url.pathname === '/bridge') {
      return new Response(STANDALONE_BRIDGE_HTML, {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }

    const match = url.pathname.match(/^\/api\/bridge\/([^/]+)\/(ws|message|chunk|poll|status)$/);
    if (match) {
      const sessionId = decodeURIComponent(match[1]!);
      const id = env.BRIDGE_SESSIONS.idFromName(sessionId);
      const stub = env.BRIDGE_SESSIONS.get(id);
      return stub.fetch(request);
    }

    return jsonResponse({ error: 'Not found' }, 404);
  },
};
