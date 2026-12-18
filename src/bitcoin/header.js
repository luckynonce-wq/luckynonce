/**
 * 80-byte block header assembly, hashing and target math.
 *
 * Layout (all little-endian):
 *   version(4) | prevBlockHash(32, internal) | merkleRoot(32, internal) |
 *   time(4) | bits(4) | nonce(4)
 */
import { i32LE, u32LE, sha256d, hexToInternal, internalToHex } from './bytes.js';

/**
 * @param {object} h
 * @param {number} h.version
 * @param {string} h.prevHash      display-order hex (as from RPC)
 * @param {Buffer} h.merkleRoot    internal-order bytes
 * @param {number} h.time
 * @param {string|number} h.bits   compact target, hex string ("207fffff") or number
 * @param {number} h.nonce
 */
export function serializeHeader({ version, prevHash, merkleRoot, time, bits, nonce }) {
  const bitsNum = typeof bits === 'string' ? parseInt(bits, 16) : bits;
  const buf = Buffer.concat([
    i32LE(version),
    hexToInternal(prevHash),
    Buffer.from(merkleRoot),
    u32LE(time),
    u32LE(bitsNum),
    u32LE(nonce),
  ]);
  if (buf.length !== 80) throw new Error('header must be 80 bytes');
  return buf;
}

/** Header hash in display order hex (the familiar 0000...-prefixed form). */
export function headerHash(header80) {
  return internalToHex(sha256d(header80));
}

/** Expand compact "bits" into a 256-bit target BigInt. */
export function bitsToTarget(bits) {
  const n = typeof bits === 'string' ? parseInt(bits, 16) : bits;
  const exponent = n >>> 24;
  const mantissa = BigInt(n & 0x007fffff);
  if (n & 0x00800000) throw new RangeError('negative compact target');
  return exponent <= 3
    ? mantissa >> BigInt(8 * (3 - exponent))
    : mantissa << BigInt(8 * (exponent - 3));
}

export const targetToHex = (t) => t.toString(16).padStart(64, '0');

/** Mainnet difficulty-1 target (bits 0x1d00ffff). */
export const DIFF1_TARGET = bitsToTarget(0x1d00ffff);

export function targetToDifficulty(target) {
  // floating difficulty is only for display
  return Number(DIFF1_TARGET) / Number(target);
}

/** True when the display-order hash is <= target. */
export function meetsTarget(hashHex, target) {
  return BigInt('0x' + hashHex) <= BigInt(target);
}

/** Count leading zero bits of a display-order hash hex string. */
export function leadingZeroBits(hashHex) {
  let bits = 0;
  for (const ch of hashHex) {
    const v = parseInt(ch, 16);
    if (v === 0) { bits += 4; continue; }
    return bits + Math.clz32(v) - 28;
  }
  return bits;
}
