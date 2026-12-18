// SPDX-License-Identifier: MIT
/**
 * Minimal, dependency-free SHA-256 used by BOTH the browser (Web Worker miner,
 * address checksum validation) and Node (unit tests verify it against
 * node:crypto). Exposes a low-level compression function so the miner can
 * cache the midstate of the first 64 header bytes.
 */

export const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export const IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

/**
 * SHA-256 compression. `state` (8 words) is updated in place using the 16
 * big-endian message words in `block` starting at `off`. `w` is a 64-word
 * scratch buffer (pass one in to avoid allocations in hot loops).
 */
export function compress(state, block, off = 0, w = new Uint32Array(64)) {
  for (let i = 0; i < 16; i++) w[i] = block[off + i];
  for (let i = 16; i < 64; i++) {
    const x = w[i - 15];
    const y = w[i - 2];
    const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
    const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
  }
  let a = state[0], b = state[1], c = state[2], d = state[3];
  let e = state[4], f = state[5], g = state[6], h = state[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0;
    d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] = (state[0] + a) | 0; state[1] = (state[1] + b) | 0;
  state[2] = (state[2] + c) | 0; state[3] = (state[3] + d) | 0;
  state[4] = (state[4] + e) | 0; state[5] = (state[5] + f) | 0;
  state[6] = (state[6] + g) | 0; state[7] = (state[7] + h) | 0;
  return state;
}

/** Read big-endian 32-bit words from bytes (length must be a multiple of 4). */
export function bytesToWordsBE(bytes) {
  const out = new Uint32Array(bytes.length >>> 2);
  for (let i = 0; i < out.length; i++) {
    const j = i * 4;
    out[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
  }
  return out;
}

export function wordsToBytesBE(words) {
  const out = new Uint8Array(words.length * 4);
  for (let i = 0; i < words.length; i++) {
    const v = words[i];
    out[i * 4] = v >>> 24; out[i * 4 + 1] = v >>> 16; out[i * 4 + 2] = v >>> 8; out[i * 4 + 3] = v;
  }
  return out;
}

/** Full SHA-256 of a Uint8Array. Returns Uint8Array(32). */
export function sha256(data) {
  const bitLen = data.length * 8;
  const padLen = ((data.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[data.length] = 0x80;
  // 64-bit big-endian length (we only support < 2^53 bits, plenty here)
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  buf[padLen - 8] = hi >>> 24; buf[padLen - 7] = hi >>> 16; buf[padLen - 6] = hi >>> 8; buf[padLen - 5] = hi;
  buf[padLen - 4] = lo >>> 24; buf[padLen - 3] = lo >>> 16; buf[padLen - 2] = lo >>> 8; buf[padLen - 1] = lo;
  const words = bytesToWordsBE(buf);
  const state = new Uint32Array(IV);
  const w = new Uint32Array(64);
  for (let off = 0; off < words.length; off += 16) compress(state, words, off, w);
  return wordsToBytesBE(state);
}

export function sha256d(data) {
  return sha256(sha256(data));
}
