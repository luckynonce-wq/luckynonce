/**
 * Byte / serialization helpers built on Node Buffers.
 */
import { createHash } from 'node:crypto';

export const sha256 = (buf) => createHash('sha256').update(buf).digest();
export const sha256d = (buf) => sha256(sha256(buf));

/** Reverse a buffer (returns a copy). Bitcoin displays hashes byte-reversed. */
export const reverse = (buf) => Buffer.from(buf).reverse();

/** Hex in "RPC/display" order -> internal little-endian bytes. */
export const hexToInternal = (hex) => reverse(Buffer.from(hex, 'hex'));
/** Internal bytes -> display hex. */
export const internalToHex = (buf) => reverse(buf).toString('hex');

export function varInt(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  if (n <= 0xffffffff) { const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b; }
  const b = Buffer.alloc(9); b[0] = 0xff; b.writeBigUInt64LE(BigInt(n), 1); return b;
}

export const u32LE = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
export const i32LE = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n | 0); return b; };
export const u64LE = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

/** Serialize bytes with a varint length prefix. */
export const varBytes = (buf) => Buffer.concat([varInt(buf.length), buf]);
