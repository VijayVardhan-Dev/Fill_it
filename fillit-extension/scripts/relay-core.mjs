import { createHash } from 'node:crypto';
import { STANDALONE_BRIDGE_HTML } from './bridge-html.mjs';
import { detectLanIp } from './lan-ip.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_QUEUED_EVENTS = 250;
const MAX_QUEUE_BYTES = 40 * 1024 * 1024;

function parseRequestUrl(rawUrl) {
  const safePath = typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : '/';
  const normalized = safePath.startsWith('//') ? `/${safePath.replace(/^\/+/, '')}` : safePath;
  return new URL(normalized, 'http://127.0.0.1');
}

function extractTransferIdFromEvent(ev) {
  if (ev.kind === 'text' && typeof ev.payload === 'string') {
    if (!ev.payload.includes('"transfer_manifest"')) return null;
    try {
      const parsed = JSON.parse(ev.payload);
      return typeof parsed?.transferId === 'string' ? parsed.transferId : null;
    } catch {
      return null;
    }
  }
  if (ev.kind === 'binary' && ev.payload && ev.payload.length >= 40) {
    const buf = Buffer.isBuffer(ev.payload) ? ev.payload : Buffer.from(ev.payload);
    if (buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x43 && buf[3] === 0x31) {
      return buf.subarray(4, 40).toString('utf8');
    }
  }
  return null;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-FillIt-Role, X-FillIt-Client-Id, X-FillIt-Transfer-Id');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, data) {
  setCorsHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readRequestBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(payloadBuffer);
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachWsConnection(socket, head, handlers) {
  let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentedOpcode = null;
  let fragmentedChunks = [];
  let closed = false;

  const sendText = (text) => {
    if (closed || socket.destroyed || !socket.writable) return;
    socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
  };

  const sendBinary = (buf) => {
    if (closed || socket.destroyed || !socket.writable) return;
    socket.write(encodeWsFrame(0x2, buf));
  };

  const close = (code = 1000) => {
    if (closed) return;
    closed = true;
    try {
      const buf = Buffer.allocUnsafe(2);
      buf.writeUInt16BE(code, 0);
      socket.write(encodeWsFrame(0x8, buf));
      socket.end();
    } catch {
      socket.destroy();
    }
  };

  socket.on('data', (chunk) => {
    if (closed) return;
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) break;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) break;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          close(1009);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + payloadLen) break;

      let payload = buffer.subarray(offset, offset + payloadLen);
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ mask[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      buffer = buffer.subarray(offset + payloadLen);

      if (opcode === 0x8) {
        close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (!closed && !socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0xA, payload));
        }
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) handlers.onText(payload.toString('utf8'));
          else handlers.onBinary(payload);
        } else {
          fragmentedOpcode = opcode;
          fragmentedChunks = [payload];
        }
      } else if (opcode === 0x0 && fragmentedOpcode !== null) {
        fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragmentedChunks);
          const op = fragmentedOpcode;
          fragmentedOpcode = null;
          fragmentedChunks = [];
          if (op === 0x1) handlers.onText(full.toString('utf8'));
          else handlers.onBinary(full);
        }
      }
    }
  });

  socket.on('close', () => {
    closed = true;
    handlers.onClose();
  });
  socket.on('error', () => {
    closed = true;
    handlers.onClose();
  });

  return { sendText, sendBinary, close };
}

export function createNodeRelay(options = {}) {
  const serveRootAsBridge = Boolean(options.serveRootAsBridge);
  const rooms = new Map();

  function getRoom(sessionId) {
    let room = rooms.get(sessionId);
    if (!room) {
      room = {
        sessionId,
        lastActive: Date.now(),
        receivers: new Set(),
        senders: new Set(),
        lastHttpSeen: { receiver: 0, sender: 0 },
        seq: 0,
        queueBytes: 0,
        events: [],
        waiters: new Set(),
      };
      rooms.set(sessionId, room);
    }
    room.lastActive = Date.now();
    return room;
  }

  function isRoleConnected(room, role) {
    const sockets = role === 'receiver' ? room.receivers : room.senders;
    if (sockets.size > 0) return true;
    return Date.now() - room.lastHttpSeen[role] < 15_000;
  }

  function pushEvent(room, targetRole, kind, payload, deliveredViaWs = false) {
    const byteSize = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
    const item = {
      seq: ++room.seq,
      targetRole,
      kind,
      payload,
      byteSize,
      deliveredViaWs,
      transferId: extractTransferIdFromEvent({ kind, payload }),
    };
    room.events.push(item);
    room.queueBytes += byteSize;

    while (room.events.length > MAX_QUEUED_EVENTS || room.queueBytes > MAX_QUEUE_BYTES) {
      const removed = room.events.shift();
      if (!removed) break;
      room.queueBytes -= removed.byteSize;
    }

    for (const waiter of Array.from(room.waiters)) {
      if (waiter.role === targetRole) {
        room.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  function pruneTransferEvents(room, transferId) {
    if (!transferId) return;
    let remainingBytes = 0;
    const kept = [];
    for (const ev of room.events) {
      if (ev.transferId === transferId) continue;
      kept.push(ev);
      remainingBytes += ev.byteSize;
    }
    room.events = kept;
    room.queueBytes = remainingBytes;
  }

  function notifyPeerStatus(room, changedRole) {
    const targetRole = changedRole === 'receiver' ? 'sender' : 'receiver';
    const connected = isRoleConnected(room, changedRole);
    const msg = JSON.stringify({ type: 'peer_status', role: changedRole, connected });
    const targets = targetRole === 'receiver' ? room.receivers : room.senders;
    let sentWs = false;
    for (const peer of targets) {
      peer.sendText(msg);
      sentWs = true;
    }
    pushEvent(room, targetRole, 'text', msg, sentWs);
  }

  function relayMessage(room, fromRole, kind, payload) {
    const targetRole = fromRole === 'sender' ? 'receiver' : 'sender';
    const targets = targetRole === 'receiver' ? room.receivers : room.senders;
    let sentWs = false;
    for (const peer of targets) {
      if (kind === 'text') peer.sendText(payload);
      else peer.sendBinary(payload);
      sentWs = true;
    }
    pushEvent(room, targetRole, kind, payload, sentWs);
  }

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [id, room] of rooms) {
      if (room.receivers.size === 0 && room.senders.size === 0 && now - room.lastActive > SESSION_TTL_MS) {
        rooms.delete(id);
      }
    }
  }, 60_000);
  cleanupInterval.unref?.();

  async function middleware(req, res, next) {
    let parsedUrl;
    try {
      parsedUrl = parseRequestUrl(req.url);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }
    const pathname = parsedUrl.pathname;

    if (pathname === '/health') {
      const hostHeader = typeof req.headers?.host === 'string' ? req.headers.host : '';
      const portMatch = hostHeader.match(/:(\d+)$/);
      const port = portMatch ? Number(portMatch[1]) : Number(process.env.RELAY_PORT ?? process.env.PORT ?? 3000);
      sendJson(res, 200, {
        ok: true,
        service: 'fillit-bridge-relay',
        runtime: 'node',
        lanOrigin: `http://${detectLanIp()}:${port}`,
      });
      return;
    }

    if (pathname === '/bridge' || (serveRootAsBridge && pathname === '/')) {
      setCorsHeaders(res);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(STANDALONE_BRIDGE_HTML);
      return;
    }

    const match = pathname.match(/^\/api\/bridge\/([^/]+)\/(message|chunk|poll|status)$/);
    if (!match) {
      next?.();
      return;
    }

    if (req.method === 'OPTIONS') {
      setCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    const sessionId = decodeURIComponent(match[1]);
    const action = match[2];
    const role = parsedUrl.searchParams.get('role') === 'receiver' ? 'receiver' : 'sender';
    const room = getRoom(sessionId);

    if (action === 'status' && req.method === 'GET') {
      sendJson(res, 200, {
        sessionId,
        receiverConnected: isRoleConnected(room, 'receiver'),
        senderConnected: isRoleConnected(room, 'sender'),
      });
      return;
    }

    if (action === 'message' && req.method === 'POST') {
      try {
        const body = (await readRequestBody(req, 1024 * 1024)).toString('utf8');
        room.lastHttpSeen[role] = Date.now();
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { /* ignore */ }
        if (parsed?.type === 'ping') {
          sendJson(res, 200, { type: 'pong' });
          return;
        }
        if (parsed?.type === 'hello') {
          notifyPeerStatus(room, role);
          sendJson(res, 200, { ok: true, peerConnected: isRoleConnected(room, role === 'sender' ? 'receiver' : 'sender') });
          return;
        }
        if (parsed?.type === 'transfer_ack' && typeof parsed.transferId === 'string') {
          pruneTransferEvents(room, parsed.transferId);
        }
        relayMessage(room, role, 'text', body);
        sendJson(res, 202, { ok: true });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Bad request' });
      }
      return;
    }

    if (action === 'chunk' && req.method === 'POST') {
      try {
        const body = await readRequestBody(req, 8 * 1024 * 1024);
        room.lastHttpSeen[role] = Date.now();
        relayMessage(room, role, 'binary', body);
        sendJson(res, 202, { ok: true });
      } catch (err) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : 'Chunk upload failed' });
      }
      return;
    }

    if (action === 'poll' && req.method === 'GET') {
      const after = Number(parsedUrl.searchParams.get('after') ?? '0') || 0;
      const waitMs = Math.min(15_000, Math.max(0, Number(parsedUrl.searchParams.get('wait') ?? '0') || 0));
      const wasConnected = isRoleConnected(room, role);
      room.lastHttpSeen[role] = Date.now();
      if (!wasConnected) notifyPeerStatus(room, role);

      let matching = room.events.filter((e) => e.targetRole === role && e.seq > after);
      if (matching.length === 0 && waitMs > 0) {
        await new Promise((resolve) => {
          const waiter = { role, timer: null, resolve: () => { clearTimeout(waiter.timer); resolve(); } };
          waiter.timer = setTimeout(() => {
            room.waiters.delete(waiter);
            resolve();
          }, waitMs);
          room.waiters.add(waiter);
        });
        matching = room.events.filter((e) => e.targetRole === role && e.seq > after);
      }

      const peerRole = role === 'receiver' ? 'sender' : 'receiver';
      const nextSeq = matching.length > 0 ? matching[matching.length - 1].seq : Math.max(after, room.seq);
      sendJson(res, 200, {
        nextSeq,
        peerConnected: isRoleConnected(room, peerRole),
        messages: matching.map((e) => ({
          seq: e.seq,
          kind: e.kind,
          payload: e.kind === 'text' ? e.payload : Buffer.from(e.payload).toString('base64'),
        })),
      });
      return;
    }

    sendJson(res, 405, { error: 'Method not allowed' });
  }

  function handleUpgrade(req, socket, head) {
    let parsedUrl;
    try {
      parsedUrl = parseRequestUrl(req.url);
    } catch {
      return false;
    }
    const match = parsedUrl.pathname.match(/^\/api\/bridge\/([^/]+)\/ws$/);
    if (!match) return false;

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return true;
    }

    const sessionId = decodeURIComponent(match[1]);
    const role = parsedUrl.searchParams.get('role') === 'receiver' ? 'receiver' : 'sender';
    const acceptKey = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`,
    );

    const room = getRoom(sessionId);
    const peerRole = role === 'receiver' ? 'sender' : 'receiver';
    const bucket = role === 'receiver' ? room.receivers : room.senders;

    const conn = attachWsConnection(socket, head, {
      onText(text) {
        room.lastActive = Date.now();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* ignore */ }
        if (parsed?.type === 'ping') {
          conn.sendText(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (parsed?.type === 'hello') {
          conn.sendText(JSON.stringify({ type: 'peer_status', role: peerRole, connected: isRoleConnected(room, peerRole) }));
          notifyPeerStatus(room, role);
          return;
        }
        if (parsed?.type === 'transfer_ack' && typeof parsed.transferId === 'string') {
          pruneTransferEvents(room, parsed.transferId);
        }
        relayMessage(room, role, 'text', text);
      },
      onBinary(buf) {
        room.lastActive = Date.now();
        relayMessage(room, role, 'binary', buf);
      },
      onClose() {
        bucket.delete(conn);
        notifyPeerStatus(room, role);
      },
    });

    bucket.add(conn);
    conn.sendText(JSON.stringify({ type: 'peer_status', role: peerRole, connected: isRoleConnected(room, peerRole) }));
    notifyPeerStatus(room, role);

    // Flush only undelivered buffered frames waiting for this role before WS connected
    const recent = room.events.filter((e) => e.targetRole === role && !e.deliveredViaWs);
    if (recent.length > 0) {
      for (const ev of recent) {
        if (role === 'receiver' && ev.kind === 'binary') {
          conn.sendBinary(ev.payload);
          ev.deliveredViaWs = true;
        } else if (role === 'receiver' && typeof ev.payload === 'string' && ev.payload.includes('"transfer_manifest"')) {
          conn.sendText(ev.payload);
          ev.deliveredViaWs = true;
        } else if (role === 'sender' && typeof ev.payload === 'string' && ev.payload.includes('"transfer_ack"')) {
          conn.sendText(ev.payload);
          ev.deliveredViaWs = true;
        }
      }
    }

    return true;
  }

  function close() {
    clearInterval(cleanupInterval);
    for (const room of rooms.values()) {
      for (const waiter of room.waiters) waiter.resolve();
      room.waiters.clear();
      for (const s of room.receivers) s.close(1001);
      for (const s of room.senders) s.close(1001);
    }
    rooms.clear();
  }

  return { middleware, handleUpgrade, close };
}
