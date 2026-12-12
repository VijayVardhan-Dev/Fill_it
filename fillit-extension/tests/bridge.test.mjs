import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';

import {
  aes256GcmDecryptPure,
  aes256GcmEncryptPure,
  createUuid,
} from '../core/aesGcm.ts';
import {
  BRIDGE_CHUNK_SIZE,
  buildBridgeShareUrl,
  createBridgeSessionCredentials,
  decodeChunkFrame,
  decryptFile,
  decryptManifest,
  encodeChunkFrame,
  encryptFile,
  encryptManifest,
} from '../core/pipeBridge.ts';
import { BridgeSenderClient } from '../core/bridgeSender.ts';
import { mutateFile, slicePdf } from '../core/fileMutator.ts';
import { createNodeRelay } from '../scripts/relay-core.mjs';
import { STANDALONE_BRIDGE_HTML } from '../scripts/bridge-html.mjs';
import { detectLanIp } from '../scripts/lan-ip.mjs';

function hexToBytes(hex) {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('AES-256-GCM pure-JS matches NIST SP 800-38D Test Case 16', () => {
  const key = hexToBytes('feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308');
  const iv = hexToBytes('cafebabefacedbaddecaf888');
  const pt = hexToBytes(
    'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a72' +
    '1c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39',
  );
  const aad = hexToBytes('feedfacedeadbeeffeedfacedeadbeefabaddad2');
  const expectedCt = '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662';
  const expectedTag = '76fc6ece0f4e1768cddf8853bb2d551b';

  const out = aes256GcmEncryptPure(key, iv, pt, aad);
  assert.equal(bytesToHex(out), expectedCt + expectedTag);

  const decrypted = aes256GcmDecryptPure(key, iv, out, aad);
  assert.equal(bytesToHex(decrypted), bytesToHex(pt));
});

test('Pure-JS AES-256-GCM interoperates with WebCrypto subtle and rejects tampering', async () => {
  const { rawKey } = createBridgeSessionCredentials();
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode('chunk:test-id:0:1');
  const plaintext = new TextEncoder().encode('Hello from HTTP LAN phone to HTTPS laptop!');

  // Pure-JS encrypt -> WebCrypto decrypt
  const pureCt = aes256GcmEncryptPure(rawKey, iv, plaintext, aad);
  const subtleKey = await webcrypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
  const subtleDecrypted = new Uint8Array(
    await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, subtleKey, pureCt),
  );
  assert.deepEqual(subtleDecrypted, plaintext);

  // WebCrypto encrypt -> Pure-JS decrypt
  const subtleEncKey = await webcrypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const subtleCt = new Uint8Array(
    await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, subtleEncKey, plaintext),
  );
  const pureDecrypted = aes256GcmDecryptPure(rawKey, iv, subtleCt, aad);
  assert.deepEqual(pureDecrypted, plaintext);

  // Tampering fails
  const tampered = new Uint8Array(pureCt);
  tampered[0] ^= 0x01;
  assert.throws(() => aes256GcmDecryptPure(rawKey, iv, tampered, aad), /Decryption failed/);
  assert.throws(() => aes256GcmDecryptPure(rawKey, iv, pureCt, new TextEncoder().encode('wrong-aad')), /Decryption failed/);
});

test('Chunked manifest & FLC1 binary frame round-trip and integrity checks', async () => {
  const { rawKey } = createBridgeSessionCredentials();
  const transferId = createUuid();
  const manifest = {
    transferId,
    name: 'portrait-photo.jpg',
    mimeType: 'image/jpeg',
    size: 512000,
    lastModified: 1700000000000,
    totalChunks: 3,
    chunkSize: BRIDGE_CHUNK_SIZE,
  };

  const encManifest = await encryptManifest(manifest, rawKey);
  const decManifest = await decryptManifest(encManifest, transferId, rawKey);
  assert.deepEqual(decManifest, manifest);

  // Wrong transferId in AAD fails
  await assert.rejects(() => decryptManifest(encManifest, createUuid(), rawKey));

  const payload = webcrypto.getRandomValues(new Uint8Array(1024));
  const frame = await encodeChunkFrame(transferId, 1, 3, payload, rawKey);
  const decoded = await decodeChunkFrame(frame, rawKey);
  assert.equal(decoded.transferId, transferId);
  assert.equal(decoded.chunkIndex, 1);
  assert.equal(decoded.totalChunks, 3);
  assert.deepEqual(decoded.plaintext, payload);

  // Tamper chunkIndex header byte -> AAD mismatch causes GCM failure
  const tamperedFrame = new Uint8Array(frame);
  tamperedFrame[43] = 2;
  await assert.rejects(() => decodeChunkFrame(tamperedFrame, rawKey));
});

test('Legacy encryptFile / decryptFile and buildBridgeShareUrl keep key in fragment', async () => {
  const { rawKey, keyBase64, sessionId } = createBridgeSessionCredentials();
  const file = new File([new TextEncoder().encode('hello fillit')], 'note.txt', { type: 'text/plain' });
  const encrypted = await encryptFile(file, rawKey);
  const decrypted = await decryptFile(encrypted.buffer, keyBase64);
  assert.equal(decrypted.name, 'note.txt');
  assert.equal(await decrypted.text(), 'hello fillit');

  const url = buildBridgeShareUrl({
    baseUrl: 'https://relay.example.com/',
    bridgePath: '/bridge',
    sessionId,
    keyBase64,
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('s'), sessionId);
  assert.equal(parsed.searchParams.get('k'), null);
  assert.ok(parsed.hash.startsWith('#k='));
});

test('Standalone bridge HTML script parses cleanly with zero syntax errors', () => {
  const match = STANDALONE_BRIDGE_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match && match[1]);
  assert.doesNotThrow(() => new Function(match[1]));
  assert.match(STANDALONE_BRIDGE_HTML, /capture="environment"/);
  assert.match(STANDALONE_BRIDGE_HTML, /pureEncrypt/);
});

test('End-to-end WebSocket multi-chunk transfer & CORS preflight via createNodeRelay', async () => {
  const relay = createNodeRelay({ serveRootAsBridge: true });
  const server = http.createServer((req, res) => {
    void relay.middleware(req, res, () => {
      res.writeHead(404);
      res.end();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!relay.handleUpgrade(req, socket, head)) socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  let sender = null;
  let receiverWs = null;

  try {
    // 1. Health & HTML endpoints
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const htmlRes = await fetch(`${baseUrl}/bridge`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /FILLIT/);

    // 2. CORS preflight must succeed without breaking session
    const preflightRes = await fetch(`${baseUrl}/api/bridge/test-session/chunk`, { method: 'OPTIONS' });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get('access-control-allow-origin'), '*');

    // 3. Full multi-chunk WebSocket transfer (450 KB -> 3 chunks)
    const { sessionId, rawKey } = createBridgeSessionCredentials();
    const bigData = new Uint8Array(randomBytes(450 * 1024));
    const expectedDigest = createHash('sha256').update(bigData).digest('hex');
    const fileToSend = new File([bigData], 'camera-scan.jpg', { type: 'image/jpeg', lastModified: 1700000100000 });

    const receivedTransfers = new Map();
    receiverWs = new WebSocket(
      `ws://127.0.0.1:${addr.port}/api/bridge/${encodeURIComponent(sessionId)}/ws?role=receiver`,
    );
    receiverWs.binaryType = 'arraybuffer';

    const receiverReady = new Promise((resolve) => {
      receiverWs.addEventListener('open', () => {
        receiverWs.send(JSON.stringify({ type: 'hello', role: 'receiver' }));
        resolve();
      });
    });

    const completedFiles = [];
    let waitForNextFile = null;
    const nextFile = () => new Promise((resolve, reject) => {
      if (completedFiles.length > 0) return resolve(completedFiles.shift());
      waitForNextFile = { resolve, reject };
    });

    receiverWs.addEventListener('message', async (ev) => {
      try {
        if (typeof ev.data === 'string') {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'transfer_manifest') {
            const manifest = await decryptManifest(msg.encryptedB64, msg.transferId, rawKey);
            receivedTransfers.set(manifest.transferId, {
              manifest,
              chunks: new Array(manifest.totalChunks).fill(null),
              count: 0,
            });
          }
        } else if (ev.data instanceof ArrayBuffer) {
          const decoded = await decodeChunkFrame(new Uint8Array(ev.data), rawKey);
          const t = receivedTransfers.get(decoded.transferId);
          assert.ok(t);
          t.chunks[decoded.chunkIndex] = decoded.plaintext;
          t.count++;
          if (t.count === t.manifest.totalChunks) {
            receiverWs.send(JSON.stringify({
              type: 'transfer_ack',
              transferId: decoded.transferId,
              status: 'received',
            }));
            const blob = new Blob(t.chunks, { type: t.manifest.mimeType });
            const done = { name: t.manifest.name, bytes: new Uint8Array(await blob.arrayBuffer()) };
            if (waitForNextFile) {
              const w = waitForNextFile;
              waitForNextFile = null;
              w.resolve(done);
            } else {
              completedFiles.push(done);
            }
          }
        }
      } catch (err) {
        if (waitForNextFile) {
          const w = waitForNextFile;
          waitForNextFile = null;
          w.reject(err);
        }
      }
    });

    await receiverReady;

    sender = new BridgeSenderClient({
      relayUrl: baseUrl,
      sessionId,
      rawKey,
    });
    sender.start();

    const progressMarks = [];
    const [, received] = await Promise.all([
      sender.sendFile(fileToSend, (pct) => progressMarks.push(pct)),
      nextFile(),
    ]);

    assert.equal(received.name, 'camera-scan.jpg');
    assert.equal(createHash('sha256').update(received.bytes).digest('hex'), expectedDigest);
    assert.equal(progressMarks[progressMarks.length - 1], 100);

    // 4. Multi-file on SAME session (0-byte edge case!)
    const emptyFile = new File([], 'empty.txt', { type: 'text/plain' });
    const [, emptyReceived] = await Promise.all([
      sender.sendFile(emptyFile),
      nextFile(),
    ]);
    assert.equal(emptyReceived.name, 'empty.txt');
    assert.equal(emptyReceived.bytes.byteLength, 0);
  } finally {
    sender?.close();
    try { receiverWs?.close(); } catch { /* ignore */ }
    relay.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HTTP poll fallback delivers manifest, binary chunk, and transfer_ack', async () => {
  const relay = createNodeRelay();
  const server = http.createServer((req, res) => {
    void relay.middleware(req, res, () => {
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const { sessionId, rawKey } = createBridgeSessionCredentials();
    const transferId = createUuid();
    const payload = new TextEncoder().encode('http-fallback-bytes');
    const manifest = {
      transferId,
      name: 'fallback.txt',
      mimeType: 'text/plain',
      size: payload.byteLength,
      lastModified: Date.now(),
      totalChunks: 1,
      chunkSize: BRIDGE_CHUNK_SIZE,
    };

    const encManifest = await encryptManifest(manifest, rawKey);
    const chunkFrame = await encodeChunkFrame(transferId, 0, 1, payload, rawKey);

    await fetch(`${baseUrl}/api/bridge/${sessionId}/message?role=sender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'transfer_manifest', transferId, encryptedB64: encManifest }),
    });
    await fetch(`${baseUrl}/api/bridge/${sessionId}/chunk?role=sender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: chunkFrame,
    });

    const pollRes = await fetch(`${baseUrl}/api/bridge/${sessionId}/poll?role=receiver&after=0&wait=0`);
    assert.equal(pollRes.status, 200);
    const pollData = await pollRes.json();
    assert.equal(pollData.messages.length, 2);
    assert.equal(pollData.messages[0].kind, 'text');
    assert.equal(pollData.messages[1].kind, 'binary');

    const parsedManifestMsg = JSON.parse(pollData.messages[0].payload);
    const decManifest = await decryptManifest(parsedManifestMsg.encryptedB64, transferId, rawKey);
    assert.equal(decManifest.name, 'fallback.txt');

    const chunkBytes = Uint8Array.from(atob(pollData.messages[1].payload), (c) => c.charCodeAt(0));
    const decoded = await decodeChunkFrame(chunkBytes, rawKey);
    assert.deepEqual(decoded.plaintext, payload);
  } finally {
    relay.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fileMutator slices PDFs and enforces strict maxSizeKB & format constraints', async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]);
  pdf.addPage([200, 200]);
  pdf.addPage([200, 200]);
  const pdfBytes = await pdf.save();
  const pdfFile = new File([pdfBytes], 'resume.pdf', { type: 'application/pdf' });

  const sliced = await slicePdf(pdfFile, [0]);
  const loadedSliced = await PDFDocument.load(await sliced.file.arrayBuffer());
  assert.equal(loadedSliced.getPageCount(), 1);

  // Oversized PDF fails strict maxSizeKB limit
  await assert.rejects(
    () => mutateFile(pdfFile, { maxSizeKB: 0.1, allowedFormats: ['.pdf'], suggestedCategory: 'Resume' }),
    /exceeds the 0.1 KB limit/,
  );

  // Wrong format rejects cleanly
  const txtFile = new File([new TextEncoder().encode('abc')], 'notes.txt', { type: 'text/plain' });
  await assert.rejects(
    () => mutateFile(txtFile, { maxSizeKB: 100, allowedFormats: ['.pdf'], suggestedCategory: 'Resume' }),
    /This field accepts \.pdf/,
  );
});

test('detectLanIp returns a valid non-empty IPv4 string', () => {
  const ip = detectLanIp();
  assert.match(ip, /^\d{1,3}(\.\d{1,3}){3}$/);
});

test('BridgeSenderClient works end-to-end over HTTP fallback when WebSocket is unavailable', async () => {
  const relay = createNodeRelay();
  const server = http.createServer((req, res) => {
    void relay.middleware(req, res, () => {
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const originalWs = globalThis.WebSocket;
  // Simulate restrictive cellular network / environment without WebSocket
  globalThis.WebSocket = undefined;

  try {
    const { sessionId, rawKey } = createBridgeSessionCredentials();
    const payload = new Uint8Array(randomBytes(210 * 1024)); // 2 chunks
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    const file = new File([payload], 'cellular-photo.jpg', { type: 'image/jpeg' });

    const sender = new BridgeSenderClient({ relayUrl: baseUrl, sessionId, rawKey });
    sender.start();

    let receiverAfter = 0;
    let receivedTransfer = null;
    const pollReceiver = (async () => {
      while (true) {
        const res = await fetch(`${baseUrl}/api/bridge/${sessionId}/poll?role=receiver&after=${receiverAfter}&wait=500`);
        const data = await res.json();
        receiverAfter = data.nextSeq;
        for (const msg of data.messages) {
          if (msg.kind === 'text') {
            const parsed = JSON.parse(msg.payload);
            if (parsed.type === 'transfer_manifest') {
              const manifest = await decryptManifest(parsed.encryptedB64, parsed.transferId, rawKey);
              receivedTransfer = { manifest, chunks: new Array(manifest.totalChunks).fill(null), count: 0 };
            }
          } else if (msg.kind === 'binary' && receivedTransfer) {
            const raw = Uint8Array.from(atob(msg.payload), (c) => c.charCodeAt(0));
            const decoded = await decodeChunkFrame(raw, rawKey);
            receivedTransfer.chunks[decoded.chunkIndex] = decoded.plaintext;
            receivedTransfer.count++;
            if (receivedTransfer.count === receivedTransfer.manifest.totalChunks) {
              await fetch(`${baseUrl}/api/bridge/${sessionId}/message?role=receiver`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'transfer_ack', transferId: decoded.transferId, status: 'received' }),
              });
              return receivedTransfer;
            }
          }
        }
      }
    })();

    await sender.sendFile(file);
    const done = await pollReceiver;
    sender.close();

    const reassembled = Buffer.concat(done.chunks.map((c) => Buffer.from(c)));
    assert.equal(done.manifest.name, 'cellular-photo.jpg');
    assert.equal(createHash('sha256').update(reassembled).digest('hex'), expectedHash);
  } finally {
    globalThis.WebSocket = originalWs;
    relay.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fileMutator converts raster image to PDF and preserves portrait aspect ratio', async () => {
  // Minimal valid 1x1 JPEG bytes
  const tinyJpg = hexToBytes(
    'ffd8ffe000104a46494600010101004800480000ffdb004300030202030202030303030403030405' +
    '0805050404050a070706080c0a0c0c0b0a0b0b0d0e12100d0e110e0b0b1016101113141515150c0f' +
    '171816141812141514ffc0000b080001000101011100ffc400140001000000000000000000000000' +
    '00000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9',
  );
  const jpgFile = new File([tinyJpg], 'portrait-id.jpg', { type: 'image/jpeg' });

  // Mock createImageBitmap & canvas for portrait scaling verification
  const origCreateBitmap = globalThis.createImageBitmap;
  const origDoc = globalThis.document;
  let capturedWidth = 0;
  let capturedHeight = 0;
  globalThis.createImageBitmap = async () => ({
    width: 3000,
    height: 4000,
    close() {},
  });
  globalThis.document = {
    createElement() {
      return {
        set width(w) { capturedWidth = w; },
        get width() { return capturedWidth; },
        set height(h) { capturedHeight = h; },
        get height() { return capturedHeight; },
        getContext() {
          return { fillStyle: '', fillRect() {}, drawImage() {} };
        },
        toBlob(cb) {
          cb(new Blob([tinyJpg], { type: 'image/jpeg' }));
        },
      };
    },
  };

  try {
    // 1. Image -> PDF when only .pdf allowed
    const pdfResult = await mutateFile(jpgFile, {
      maxSizeKB: null,
      allowedFormats: ['.pdf'],
      suggestedCategory: 'Identity',
    });
    assert.equal(pdfResult.file.type, 'application/pdf');
    assert.equal(pdfResult.file.name, 'portrait-id.pdf');
    assert.ok(pdfResult.operations.includes('Image → PDF'));
    const parsedPdf = await PDFDocument.load(await pdfResult.file.arrayBuffer());
    assert.equal(parsedPdf.getPageCount(), 1);

    // 2. Portrait-safe scaling (3000x4000 -> 1536x2048, NOT 810x1080)
    await mutateFile(new File([new Uint8Array(60000)], 'tall.jpg', { type: 'image/jpeg' }), {
      maxSizeKB: 50,
      allowedFormats: ['.jpg', '.jpeg'],
      suggestedCategory: 'Photo',
    });
    assert.equal(capturedWidth, 1536);
    assert.equal(capturedHeight, 2048);
  } finally {
    globalThis.createImageBitmap = origCreateBitmap;
    globalThis.document = origDoc;
  }
});

test('relay-worker bridgeHtml matches fillit-extension bridge-html', () => {
  const extHtml = readFileSync(new URL('../scripts/bridge-html.mjs', import.meta.url), 'utf8')
    .replace('export const STANDALONE_BRIDGE_HTML =', '');
  const workerHtml = readFileSync(new URL('../../relay-worker/src/bridgeHtml.ts', import.meta.url), 'utf8')
    .replace('export const STANDALONE_BRIDGE_HTML: string =', '');
  assert.equal(workerHtml.trim(), extHtml.trim());
});

test('Relay does not replay already-delivered or acknowledged transfers on WS reconnect', async () => {
  const relay = createNodeRelay();
  const server = http.createServer((req, res) => {
    void relay.middleware(req, res, () => {
      res.writeHead(404);
      res.end();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!relay.handleUpgrade(req, socket, head)) socket.destroy();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const { sessionId, rawKey } = createBridgeSessionCredentials();
    const rx1 = new WebSocket(`ws://127.0.0.1:${addr.port}/api/bridge/${sessionId}/ws?role=receiver`);
    rx1.binaryType = 'arraybuffer';
    await new Promise((res) => rx1.addEventListener('open', res));

    const sender = new BridgeSenderClient({ relayUrl: baseUrl, sessionId, rawKey });
    sender.start();

    let rx1Manifests = 0;
    const ackSent = new Promise((res) => {
      rx1.addEventListener('message', async (ev) => {
        if (typeof ev.data === 'string') {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'transfer_manifest') rx1Manifests++;
        } else if (ev.data instanceof ArrayBuffer) {
          const decoded = await decodeChunkFrame(new Uint8Array(ev.data), rawKey);
          rx1.send(JSON.stringify({ type: 'transfer_ack', transferId: decoded.transferId, status: 'received' }));
          res();
        }
      });
    });

    await Promise.all([
      sender.sendFile(new File([new Uint8Array([1, 2, 3, 4])], 'once.bin', { type: 'application/octet-stream' })),
      ackSent,
    ]);
    assert.equal(rx1Manifests, 1);

    // Reconnect receiver WS; old transfer must NOT be replayed
    rx1.close();
    const rx2 = new WebSocket(`ws://127.0.0.1:${addr.port}/api/bridge/${sessionId}/ws?role=receiver`);
    rx2.binaryType = 'arraybuffer';
    const replayed = [];
    rx2.addEventListener('message', (ev) => {
      if (typeof ev.data === 'string') {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'transfer_manifest') replayed.push(msg);
      } else {
        replayed.push(ev.data);
      }
    });
    await new Promise((res) => rx2.addEventListener('open', res));
    await new Promise((res) => setTimeout(res, 150));
    assert.equal(replayed.length, 0);

    // Also verify HTTP poll fallback sees 0 pruned transfer events
    const pollRes = await fetch(`${baseUrl}/api/bridge/${sessionId}/poll?role=receiver&after=0&wait=0`);
    const pollData = await pollRes.json();
    const replayedPollTransfers = pollData.messages.filter((m) => m.kind === 'binary' || (m.kind === 'text' && m.payload.includes('transfer_manifest')));
    assert.equal(replayedPollTransfers.length, 0);

    sender.close();
    rx2.close();
  } finally {
    relay.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fileMutator normalizes .jpeg <-> .jpg equivalence', async () => {
  const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const jpegFile = new File([jpgBytes], 'id-card.jpeg', { type: 'image/jpeg' });
  const result = await mutateFile(jpegFile, {
    maxSizeKB: 50,
    allowedFormats: ['.jpg'],
    suggestedCategory: 'Identity',
  });
  assert.equal(result.file.name, 'id-card.jpg');
  assert.equal(result.file.type, 'image/jpeg');
});

test('relay-worker BridgeSessionDO compiles cleanly with TS and handles CORS, /bridge, HTTP fallback, and ack pruning', async () => {
  const ts = (await import('typescript')).default;
  const { fileURLToPath } = await import('node:url');
  const workerFile = fileURLToPath(new URL('../../relay-worker/src/index.ts', import.meta.url));
  const workerSource = readFileSync(workerFile, 'utf8');

  // Typecheck relay-worker/src/index.ts with minimal Cloudflare Workers ambient declarations
  const cfAmbientDts = `
    interface DurableObjectState { storage: { setAlarm(time: number): Promise<void> }; }
    interface DurableObjectNamespace { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> }; }
    interface DurableObject { fetch(request: Request): Response | Promise<Response>; alarm?(): void | Promise<void>; }
    declare class WebSocketPair { 0: WebSocket; 1: WebSocket & { accept(): void }; }
    interface ResponseInit { webSocket?: WebSocket | null; }
  `;
  const compilerOpts = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const host = ts.createCompilerHost(compilerOpts);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (f) => f === 'cf-ambient.d.ts' || origFileExists(f);
  host.readFile = (f) => (f === 'cf-ambient.d.ts' ? cfAmbientDts : origReadFile(f));
  host.getSourceFile = (fileName, lang) => {
    if (fileName === 'cf-ambient.d.ts') return ts.createSourceFile(fileName, cfAmbientDts, lang);
    return origGetSourceFile(fileName, lang);
  };
  const program = ts.createProgram(['cf-ambient.d.ts', workerFile], compilerOpts, host);
  const diags = ts.getPreEmitDiagnostics(program).filter((d) => d.file && !d.file.fileName.includes('node_modules'));
  assert.deepEqual(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), []);

  // Transpile worker + bridgeHtml into executable ESM for runtime DO verification
  const patchedSource = workerSource.replace(
    "import { STANDALONE_BRIDGE_HTML } from './bridgeHtml';",
    `const STANDALONE_BRIDGE_HTML = ${JSON.stringify(STANDALONE_BRIDGE_HTML)};`,
  );
  const transpiled = ts.transpileModule(patchedSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  const workerMod = await import(`data:text/javascript;base64,${Buffer.from(transpiled.outputText, 'utf8').toString('base64')}`);
  const worker = workerMod.default;
  const BridgeSessionDO = workerMod.BridgeSessionDO;

  const mockState = {
    storage: {
      async setAlarm() {},
    },
  };
  const instances = new Map();
  const env = {
    BRIDGE_SESSIONS: {
      idFromName(name) { return name; },
      get(id) {
        if (!instances.has(id)) instances.set(id, new BridgeSessionDO(mockState));
        return instances.get(id);
      },
    },
  };

  // Health & Bridge HTML & CORS
  const health = await worker.fetch(new Request('https://relay.example.com/health'), env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).runtime, 'cloudflare-workers');

  const html = await worker.fetch(new Request('https://relay.example.com/bridge'), env);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /pureEncrypt/);

  const preflight = await worker.fetch(
    new Request('https://relay.example.com/api/bridge/s1/chunk', { method: 'OPTIONS' }),
    env,
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

  // Transfer + poll + ack prune
  const { sessionId, rawKey } = createBridgeSessionCredentials();
  const transferId = createUuid();
  const payload = new TextEncoder().encode('cf-do-bytes');
  const manifest = {
    transferId,
    name: 'worker-test.txt',
    mimeType: 'text/plain',
    size: payload.byteLength,
    lastModified: Date.now(),
    totalChunks: 1,
    chunkSize: BRIDGE_CHUNK_SIZE,
  };
  const encManifest = await encryptManifest(manifest, rawKey);
  const frame = await encodeChunkFrame(transferId, 0, 1, payload, rawKey);

  const mRes = await worker.fetch(
    new Request(`https://relay.example.com/api/bridge/${sessionId}/message?role=sender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'transfer_manifest', transferId, encryptedB64: encManifest }),
    }),
    env,
  );
  assert.equal(mRes.status, 202);

  const cRes = await worker.fetch(
    new Request(`https://relay.example.com/api/bridge/${sessionId}/chunk?role=sender`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: frame,
    }),
    env,
  );
  assert.equal(cRes.status, 202);

  const poll1 = await worker.fetch(
    new Request(`https://relay.example.com/api/bridge/${sessionId}/poll?role=receiver&after=0&wait=0`),
    env,
  );
  const poll1Json = await poll1.json();
  assert.equal(poll1Json.messages.length, 2);

  // Send transfer_ack -> should prune transfer events
  await worker.fetch(
    new Request(`https://relay.example.com/api/bridge/${sessionId}/message?role=receiver`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'transfer_ack', transferId, status: 'received' }),
    }),
    env,
  );

  const poll2 = await worker.fetch(
    new Request(`https://relay.example.com/api/bridge/${sessionId}/poll?role=receiver&after=0&wait=0`),
    env,
  );
  const poll2Json = await poll2.json();
  const leftover = poll2Json.messages.filter((m) => m.kind === 'binary' || (m.kind === 'text' && m.payload.includes('transfer_manifest')));
  assert.equal(leftover.length, 0);
});

test('storageBridge preserves explicitly cleared relay URLs without reverting to defaults', async () => {
  const store = new Map();
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
  try {
    const { getBridgeConfig, setBridgeConfig } = await import('../core/storageBridge.ts');
    await setBridgeConfig({ cloudRelayUrl: 'https://relay.example.com', autoDownload: true });
    let cfg = await getBridgeConfig();
    assert.equal(cfg.cloudRelayUrl, 'https://relay.example.com');
    assert.equal(cfg.autoDownload, true);

    await setBridgeConfig({ cloudRelayUrl: '' });
    cfg = await getBridgeConfig();
    assert.equal(cfg.cloudRelayUrl, '');
    assert.equal(cfg.autoDownload, true);
  } finally {
    globalThis.localStorage = prevLocalStorage;
  }
});
