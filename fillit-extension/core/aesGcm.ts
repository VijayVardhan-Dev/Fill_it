// AES-256-GCM with WebCrypto primary and pure-JS NIST SP 800-38D fallback
// so client-side E2EE works even on non-HTTPS local LAN URLs (where
// crypto.subtle is unavailable in mobile Safari/Chrome).

const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

function xtime(a: number): number {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function expandAes256Key(key: Uint8Array): Uint8Array {
  if (key.byteLength !== 32) {
    throw new Error(`AES-256 requires a 32-byte key (received ${key.byteLength}).`);
  }
  const expanded = new Uint8Array(240); // 15 round keys * 16 bytes
  expanded.set(key);
  let bytesGenerated = 32;
  let rconIdx = 0;
  const temp = new Uint8Array(4);

  while (bytesGenerated < 240) {
    temp[0] = expanded[bytesGenerated - 4]!;
    temp[1] = expanded[bytesGenerated - 3]!;
    temp[2] = expanded[bytesGenerated - 2]!;
    temp[3] = expanded[bytesGenerated - 1]!;

    if (bytesGenerated % 32 === 0) {
      const t = temp[0]!;
      temp[0] = SBOX[temp[1]!]! ^ RCON[rconIdx++]!;
      temp[1] = SBOX[temp[2]!]!;
      temp[2] = SBOX[temp[3]!]!;
      temp[3] = SBOX[t]!;
    } else if (bytesGenerated % 32 === 16) {
      temp[0] = SBOX[temp[0]!]!;
      temp[1] = SBOX[temp[1]!]!;
      temp[2] = SBOX[temp[2]!]!;
      temp[3] = SBOX[temp[3]!]!;
    }

    for (let i = 0; i < 4; i++) {
      expanded[bytesGenerated] = expanded[bytesGenerated - 32]! ^ temp[i]!;
      bytesGenerated++;
    }
  }
  return expanded;
}

function aes256EncryptBlock(input: Uint8Array, roundKeys: Uint8Array, out: Uint8Array): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i]! ^ roundKeys[i]!;

  for (let round = 1; round <= 14; round++) {
    // SubBytes + ShiftRows
    const b0 = SBOX[s[0]!]!, b1 = SBOX[s[5]!]!, b2 = SBOX[s[10]!]!, b3 = SBOX[s[15]!]!;
    const b4 = SBOX[s[4]!]!, b5 = SBOX[s[9]!]!, b6 = SBOX[s[14]!]!, b7 = SBOX[s[3]!]!;
    const b8 = SBOX[s[8]!]!, b9 = SBOX[s[13]!]!, b10 = SBOX[s[2]!]!, b11 = SBOX[s[7]!]!;
    const b12 = SBOX[s[12]!]!, b13 = SBOX[s[1]!]!, b14 = SBOX[s[6]!]!, b15 = SBOX[s[11]!]!;

    const rkOffset = round * 16;
    if (round < 14) {
      // MixColumns + AddRoundKey (unrolled to avoid per-block array allocations)
      let t = b0 ^ b1 ^ b2 ^ b3;
      s[0] = b0 ^ t ^ xtime(b0 ^ b1) ^ roundKeys[rkOffset]!;
      s[1] = b1 ^ t ^ xtime(b1 ^ b2) ^ roundKeys[rkOffset + 1]!;
      s[2] = b2 ^ t ^ xtime(b2 ^ b3) ^ roundKeys[rkOffset + 2]!;
      s[3] = b3 ^ t ^ xtime(b3 ^ b0) ^ roundKeys[rkOffset + 3]!;

      t = b4 ^ b5 ^ b6 ^ b7;
      s[4] = b4 ^ t ^ xtime(b4 ^ b5) ^ roundKeys[rkOffset + 4]!;
      s[5] = b5 ^ t ^ xtime(b5 ^ b6) ^ roundKeys[rkOffset + 5]!;
      s[6] = b6 ^ t ^ xtime(b6 ^ b7) ^ roundKeys[rkOffset + 6]!;
      s[7] = b7 ^ t ^ xtime(b7 ^ b4) ^ roundKeys[rkOffset + 7]!;

      t = b8 ^ b9 ^ b10 ^ b11;
      s[8] = b8 ^ t ^ xtime(b8 ^ b9) ^ roundKeys[rkOffset + 8]!;
      s[9] = b9 ^ t ^ xtime(b9 ^ b10) ^ roundKeys[rkOffset + 9]!;
      s[10] = b10 ^ t ^ xtime(b10 ^ b11) ^ roundKeys[rkOffset + 10]!;
      s[11] = b11 ^ t ^ xtime(b11 ^ b8) ^ roundKeys[rkOffset + 11]!;

      t = b12 ^ b13 ^ b14 ^ b15;
      s[12] = b12 ^ t ^ xtime(b12 ^ b13) ^ roundKeys[rkOffset + 12]!;
      s[13] = b13 ^ t ^ xtime(b13 ^ b14) ^ roundKeys[rkOffset + 13]!;
      s[14] = b14 ^ t ^ xtime(b14 ^ b15) ^ roundKeys[rkOffset + 14]!;
      s[15] = b15 ^ t ^ xtime(b15 ^ b12) ^ roundKeys[rkOffset + 15]!;
    } else {
      s[0] = b0 ^ roundKeys[rkOffset]!;
      s[1] = b1 ^ roundKeys[rkOffset + 1]!;
      s[2] = b2 ^ roundKeys[rkOffset + 2]!;
      s[3] = b3 ^ roundKeys[rkOffset + 3]!;
      s[4] = b4 ^ roundKeys[rkOffset + 4]!;
      s[5] = b5 ^ roundKeys[rkOffset + 5]!;
      s[6] = b6 ^ roundKeys[rkOffset + 6]!;
      s[7] = b7 ^ roundKeys[rkOffset + 7]!;
      s[8] = b8 ^ roundKeys[rkOffset + 8]!;
      s[9] = b9 ^ roundKeys[rkOffset + 9]!;
      s[10] = b10 ^ roundKeys[rkOffset + 10]!;
      s[11] = b11 ^ roundKeys[rkOffset + 11]!;
      s[12] = b12 ^ roundKeys[rkOffset + 12]!;
      s[13] = b13 ^ roundKeys[rkOffset + 13]!;
      s[14] = b14 ^ roundKeys[rkOffset + 14]!;
      s[15] = b15 ^ roundKeys[rkOffset + 15]!;
    }
  }
  out.set(s);
}

// Multiply X and Y in GF(2^128) using NIST SP 800-38D Algorithm 1.
function gfMul(x: Uint8Array, y: Uint8Array, out: Uint8Array, zScratch: Uint8Array, vScratch: Uint8Array): void {
  zScratch.fill(0);
  vScratch.set(y);

  for (let i = 0; i < 128; i++) {
    const bit = (x[i >> 3]! >> (7 - (i & 7))) & 1;
    if (bit) {
      for (let j = 0; j < 16; j++) zScratch[j] = zScratch[j]! ^ vScratch[j]!;
    }
    const lsb = vScratch[15]! & 1;
    for (let j = 15; j > 0; j--) {
      vScratch[j] = (vScratch[j]! >>> 1) | ((vScratch[j - 1]! & 1) << 7);
    }
    vScratch[0] = vScratch[0]! >>> 1;
    if (lsb) vScratch[0] = vScratch[0]! ^ 0xe1;
  }
  out.set(zScratch);
}

function ghash(h: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const acc = new Uint8Array(16);
  const block = new Uint8Array(16);
  const zScratch = new Uint8Array(16);
  const vScratch = new Uint8Array(16);

  const feed = (data: Uint8Array) => {
    for (let offset = 0; offset < data.byteLength; offset += 16) {
      const len = Math.min(16, data.byteLength - offset);
      for (let i = 0; i < 16; i++) {
        block[i] = i < len ? acc[i]! ^ data[offset + i]! : acc[i]!;
      }
      gfMul(block, h, acc, zScratch, vScratch);
    }
  };

  if (aad.byteLength > 0) feed(aad);
  if (ciphertext.byteLength > 0) feed(ciphertext);

  // 64-bit big-endian bit lengths of AAD and ciphertext
  const lenBlock = new Uint8Array(16);
  const aadBits = BigInt(aad.byteLength) * 8n;
  const ctBits = BigInt(ciphertext.byteLength) * 8n;
  const view = new DataView(lenBlock.buffer);
  view.setBigUint64(0, aadBits, false);
  view.setBigUint64(8, ctBits, false);
  for (let i = 0; i < 16; i++) block[i] = acc[i]! ^ lenBlock[i]!;
  gfMul(block, h, acc, zScratch, vScratch);
  return acc;
}

function inc32(counter: Uint8Array): void {
  for (let i = 15; i >= 12; i--) {
    const next = (counter[i]! + 1) & 0xff;
    counter[i] = next;
    if (next !== 0) break;
  }
}

function gctr(roundKeys: Uint8Array, icb: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.byteLength);
  if (input.byteLength === 0) return out;
  const counter = new Uint8Array(icb);
  const keystream = new Uint8Array(16);

  for (let offset = 0; offset < input.byteLength; offset += 16) {
    aes256EncryptBlock(counter, roundKeys, keystream);
    const len = Math.min(16, input.byteLength - offset);
    for (let i = 0; i < len; i++) {
      out[offset + i] = input[offset + i]! ^ keystream[i]!;
    }
    inc32(counter);
  }
  return out;
}

function buildJ0(iv: Uint8Array): Uint8Array {
  if (iv.byteLength !== 12) {
    throw new Error(`AES-GCM requires a 12-byte IV (received ${iv.byteLength}).`);
  }
  const j0 = new Uint8Array(16);
  j0.set(iv, 0);
  j0[15] = 1;
  return j0;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function aes256GcmEncryptPure(
  rawKey: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const roundKeys = expandAes256Key(rawKey);
  const h = new Uint8Array(16);
  aes256EncryptBlock(new Uint8Array(16), roundKeys, h);

  const j0 = buildJ0(iv);
  const cb = new Uint8Array(j0);
  inc32(cb);
  const ciphertext = gctr(roundKeys, cb, plaintext);

  const s = ghash(h, aad, ciphertext);
  const tag = gctr(roundKeys, j0, s);

  const output = new Uint8Array(ciphertext.byteLength + 16);
  output.set(ciphertext, 0);
  output.set(tag, ciphertext.byteLength);
  return output;
}

export function aes256GcmDecryptPure(
  rawKey: Uint8Array,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (ciphertextWithTag.byteLength < 16) {
    throw new Error('Encrypted payload is missing its GCM authentication tag.');
  }
  const roundKeys = expandAes256Key(rawKey);
  const h = new Uint8Array(16);
  aes256EncryptBlock(new Uint8Array(16), roundKeys, h);

  const ciphertextLen = ciphertextWithTag.byteLength - 16;
  const ciphertext = ciphertextWithTag.subarray(0, ciphertextLen);
  const receivedTag = ciphertextWithTag.subarray(ciphertextLen);

  const j0 = buildJ0(iv);
  const s = ghash(h, aad, ciphertext);
  const expectedTag = gctr(roundKeys, j0, s);
  if (!constantTimeEqual(expectedTag, receivedTag)) {
    throw new Error('Decryption failed: invalid key or tampered payload.');
  }

  const cb = new Uint8Array(j0);
  inc32(cb);
  return gctr(roundKeys, cb, ciphertext);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function hasWebCryptoSubtle(): boolean {
  return typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.subtle !== 'undefined';
}

export async function encryptAesGcm(
  rawKey: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (hasWebCryptoSubtle()) {
    const key = await globalThis.crypto.subtle.importKey('raw', toArrayBuffer(rawKey), 'AES-GCM', false, ['encrypt']);
    const params: AesGcmParams = aad && aad.byteLength > 0
      ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) }
      : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
    const encrypted = await globalThis.crypto.subtle.encrypt(params, key, toArrayBuffer(plaintext));
    return new Uint8Array(encrypted);
  }
  return aes256GcmEncryptPure(rawKey, iv, plaintext, aad);
}

export async function decryptAesGcm(
  rawKey: Uint8Array,
  iv: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (hasWebCryptoSubtle()) {
    const key = await globalThis.crypto.subtle.importKey('raw', toArrayBuffer(rawKey), 'AES-GCM', false, ['decrypt']);
    const params: AesGcmParams = aad && aad.byteLength > 0
      ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) }
      : { name: 'AES-GCM', iv: toArrayBuffer(iv) };
    const decrypted = await globalThis.crypto.subtle.decrypt(params, key, toArrayBuffer(ciphertextWithTag));
    return new Uint8Array(decrypted);
  }
  return aes256GcmDecryptPure(rawKey, iv, ciphertextWithTag, aad);
}

export function createUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
