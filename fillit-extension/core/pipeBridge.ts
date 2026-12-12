import { createUuid, decryptAesGcm, encryptAesGcm } from './aesGcm.ts';

const IV_LENGTH = 12;
export const BRIDGE_CHUNK_SIZE = 192 * 1024; // 192 KB plaintext per encrypted frame
const CHUNK_MAGIC = new Uint8Array([0x46, 0x4c, 0x43, 0x31]); // "FLC1"
const TRANSFER_ID_BYTES = 36;
const CHUNK_HEADER_BYTES = 4 + TRANSFER_ID_BYTES + 4 + 4; // 48 bytes

export interface EncryptedFilePayload {
  file: File;
  iv: Uint8Array;
}

export interface TransferManifest {
  transferId: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  totalChunks: number;
  chunkSize: number;
}

export interface DecodedChunkFrame {
  transferId: string;
  chunkIndex: number;
  totalChunks: number;
  plaintext: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out);
  } else {
    for (let i = 0; i < length; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

export function createBridgeKey(): { rawKey: Uint8Array; keyBase64: string } {
  const rawKey = randomBytes(32);
  return { rawKey, keyBase64: bytesToBase64Url(rawKey) };
}

export function createBridgeSessionCredentials(): { sessionId: string; rawKey: Uint8Array; keyBase64: string } {
  const sessionId = createUuid();
  const { rawKey, keyBase64 } = createBridgeKey();
  return { sessionId, rawKey, keyBase64 };
}

function manifestAad(transferId: string): Uint8Array {
  return textEncoder.encode(`manifest:${transferId}`);
}

function chunkAad(transferId: string, chunkIndex: number, totalChunks: number): Uint8Array {
  return textEncoder.encode(`chunk:${transferId}:${chunkIndex}:${totalChunks}`);
}

export async function encryptManifest(manifest: TransferManifest, rawKey: Uint8Array): Promise<string> {
  const iv = randomBytes(IV_LENGTH);
  const plaintext = textEncoder.encode(JSON.stringify(manifest));
  const ciphertext = await encryptAesGcm(rawKey, iv, plaintext, manifestAad(manifest.transferId));
  const combined = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, IV_LENGTH);
  return bytesToBase64(combined);
}

export async function decryptManifest(
  encryptedB64: string,
  transferId: string,
  rawKey: Uint8Array,
): Promise<TransferManifest> {
  const combined = base64ToBytes(encryptedB64);
  if (combined.byteLength <= IV_LENGTH + 16) {
    throw new Error('Encrypted transfer manifest is malformed.');
  }
  const iv = combined.subarray(0, IV_LENGTH);
  const ciphertext = combined.subarray(IV_LENGTH);
  const plaintext = await decryptAesGcm(rawKey, iv, ciphertext, manifestAad(transferId));
  const parsed = JSON.parse(textDecoder.decode(plaintext)) as Partial<TransferManifest>;
  if (!parsed.transferId || parsed.transferId !== transferId || !parsed.name || typeof parsed.totalChunks !== 'number') {
    throw new Error('Transfer manifest failed integrity validation.');
  }
  return {
    transferId: parsed.transferId,
    name: parsed.name,
    mimeType: parsed.mimeType || 'application/octet-stream',
    size: Number(parsed.size ?? 0),
    lastModified: Number(parsed.lastModified ?? Date.now()),
    totalChunks: parsed.totalChunks,
    chunkSize: Number(parsed.chunkSize ?? BRIDGE_CHUNK_SIZE),
  };
}

export async function encodeChunkFrame(
  transferId: string,
  chunkIndex: number,
  totalChunks: number,
  chunkBytes: Uint8Array,
  rawKey: Uint8Array,
): Promise<Uint8Array> {
  const transferIdBytes = textEncoder.encode(transferId);
  if (transferIdBytes.byteLength !== TRANSFER_ID_BYTES) {
    throw new Error(`transferId must be a 36-byte UUID string (got ${transferIdBytes.byteLength}).`);
  }
  const iv = randomBytes(IV_LENGTH);
  const ciphertext = await encryptAesGcm(
    rawKey,
    iv,
    chunkBytes,
    chunkAad(transferId, chunkIndex, totalChunks),
  );
  const frame = new Uint8Array(CHUNK_HEADER_BYTES + IV_LENGTH + ciphertext.byteLength);
  frame.set(CHUNK_MAGIC, 0);
  frame.set(transferIdBytes, 4);
  const view = new DataView(frame.buffer, frame.byteOffset, CHUNK_HEADER_BYTES);
  view.setUint32(4 + TRANSFER_ID_BYTES, chunkIndex, false);
  view.setUint32(4 + TRANSFER_ID_BYTES + 4, totalChunks, false);
  frame.set(iv, CHUNK_HEADER_BYTES);
  frame.set(ciphertext, CHUNK_HEADER_BYTES + IV_LENGTH);
  return frame;
}

export async function decodeChunkFrame(
  frameBytes: Uint8Array,
  rawKey: Uint8Array,
): Promise<DecodedChunkFrame> {
  if (frameBytes.byteLength < CHUNK_HEADER_BYTES + IV_LENGTH + 16) {
    throw new Error('Encrypted chunk frame is truncated.');
  }
  for (let i = 0; i < 4; i++) {
    if (frameBytes[i] !== CHUNK_MAGIC[i]) {
      throw new Error('Invalid chunk frame magic header.');
    }
  }
  const transferId = textDecoder.decode(frameBytes.subarray(4, 4 + TRANSFER_ID_BYTES));
  const view = new DataView(frameBytes.buffer, frameBytes.byteOffset, CHUNK_HEADER_BYTES);
  const chunkIndex = view.getUint32(4 + TRANSFER_ID_BYTES, false);
  const totalChunks = view.getUint32(4 + TRANSFER_ID_BYTES + 4, false);
  if (totalChunks < 1 || chunkIndex >= totalChunks) {
    throw new Error(`Invalid chunk index ${chunkIndex}/${totalChunks}.`);
  }
  const iv = frameBytes.subarray(CHUNK_HEADER_BYTES, CHUNK_HEADER_BYTES + IV_LENGTH);
  const ciphertext = frameBytes.subarray(CHUNK_HEADER_BYTES + IV_LENGTH);
  const plaintext = await decryptAesGcm(
    rawKey,
    iv,
    ciphertext,
    chunkAad(transferId, chunkIndex, totalChunks),
  );
  return { transferId, chunkIndex, totalChunks, plaintext };
}

export async function encryptFile(file: File, rawKey: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(IV_LENGTH);
  const metadata = textEncoder.encode(JSON.stringify({
    name: file.name,
    type: file.type || 'application/octet-stream',
    lastModified: file.lastModified,
  }));
  const content = new Uint8Array(await file.arrayBuffer());
  const payload = new Uint8Array(4 + metadata.byteLength + content.byteLength);
  new DataView(payload.buffer).setUint32(0, metadata.byteLength);
  payload.set(metadata, 4);
  payload.set(content, 4 + metadata.byteLength);
  const ciphertext = await encryptAesGcm(rawKey, iv, payload);
  const result = new Uint8Array(iv.byteLength + ciphertext.byteLength);
  result.set(iv, 0);
  result.set(ciphertext, iv.byteLength);
  return result;
}

export async function decryptFile(payload: ArrayBuffer, keyBase64: string): Promise<File> {
  const bytes = new Uint8Array(payload);
  if (bytes.byteLength <= IV_LENGTH + 16) throw new Error('The encrypted file payload is empty.');
  const iv = bytes.subarray(0, IV_LENGTH);
  const ciphertext = bytes.subarray(IV_LENGTH);
  const rawKey = base64UrlToBytes(keyBase64);
  const plaintext = await decryptAesGcm(rawKey, iv, ciphertext);
  if (plaintext.byteLength < 4) throw new Error('The encrypted file metadata is invalid.');
  const metadataLength = new DataView(plaintext.buffer, plaintext.byteOffset, 4).getUint32(0);
  const metadataEnd = 4 + metadataLength;
  if (metadataEnd > plaintext.byteLength) throw new Error('The encrypted file metadata is truncated.');
  const metadata = JSON.parse(textDecoder.decode(plaintext.subarray(4, metadataEnd))) as {
    name?: string;
    type?: string;
    lastModified?: number;
  };
  if (!metadata.name) throw new Error('The encrypted file has no filename.');
  const fileBytes = new Uint8Array(plaintext.subarray(metadataEnd));
  return new File([fileBytes], metadata.name, {
    type: metadata.type || 'application/octet-stream',
    lastModified: metadata.lastModified,
  });
}

export function buildBridgeShareUrl(params: {
  baseUrl: string;
  bridgePath: string;
  sessionId: string;
  keyBase64: string;
  relayUrl?: string;
}): string {
  const cleanBase = params.baseUrl.replace(/\/+$/, '');
  const cleanPath = params.bridgePath.startsWith('/') ? params.bridgePath : `/${params.bridgePath}`;
  const query = new URLSearchParams({ s: params.sessionId });
  if (params.relayUrl && params.relayUrl.replace(/\/+$/, '') !== cleanBase) {
    query.set('r', params.relayUrl.replace(/\/+$/, ''));
  }
  return `${cleanBase}${cleanPath}?${query.toString()}#k=${encodeURIComponent(params.keyBase64)}`;
}

export function normalizeRelayUrl(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export function toWebSocketUrl(httpUrl: string, path: string): string {
  const clean = httpUrl.replace(/\/+$/, '');
  const wsBase = clean.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}${path.startsWith('/') ? path : `/${path}`}`;
}
