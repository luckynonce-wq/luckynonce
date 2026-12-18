// SPDX-License-Identifier: MIT
/**
 * Coinbase transaction construction.
 *
 * scriptSig layout (must be 2..100 bytes):
 *   <BIP34 height push> <8-byte extranonce push> <tag push>
 *
 * The extranonce lets the server hand every browser worker a distinct
 * search space (distinct Merkle root) while the payout OUTPUTS stay
 * identical for the whole round.
 *
 * If the template carries a `default_witness_commitment`, a zero-value
 * OP_RETURN output with that script is appended and the coinbase gets the
 * 32-byte all-zero witness reserved value (BIP141).
 */
import { varInt, varBytes, u32LE, u64LE, i32LE, sha256d, internalToHex } from './bytes.js';
import { merkleRoot } from './merkle.js';

export const EXTRANONCE_SIZE = 8;
export const WITNESS_RESERVED_VALUE = Buffer.alloc(32, 0);

/**
 * BIP141 witness commitment scriptPubKey for a block given the non-coinbase
 * wtxids (internal byte order).
 */
export function computeWitnessCommitment(otherWtxids) {
  const root = merkleRoot([Buffer.alloc(32, 0), ...otherWtxids]);
  const commitment = sha256d(Buffer.concat([root, WITNESS_RESERVED_VALUE]));
  return '6a24aa21a9ed' + commitment.toString('hex');
}

/** Minimal script push of raw bytes. */
export function pushData(buf) {
  const len = buf.length;
  if (len < 0x4c) return Buffer.concat([Buffer.from([len]), buf]);
  if (len <= 0xff) return Buffer.concat([Buffer.from([0x4c, len]), buf]);
  throw new RangeError('push too large for coinbase');
}

/** CScriptNum encoding of a non-negative integer (minimal, little-endian, sign bit). */
export function scriptNum(n) {
  if (n === 0) return Buffer.alloc(0);
  const out = [];
  let v = n;
  while (v > 0) { out.push(v & 0xff); v = Math.floor(v / 256); }
  if (out[out.length - 1] & 0x80) out.push(0x00);
  return Buffer.from(out);
}

/**
 * BIP34 height serialization exactly as Bitcoin Core's `CScript() << nHeight`:
 * 0 -> OP_0, 1..16 -> OP_1..OP_16, otherwise a minimal CScriptNum push.
 */
export function encodeHeight(height) {
  if (!Number.isInteger(height) || height < 0) throw new RangeError('bad height');
  if (height === 0) return Buffer.from([0x00]);
  if (height <= 16) return Buffer.from([0x50 + height]);
  return pushData(scriptNum(height));
}

export function buildScriptSig(height, extranonce, tag = '/LuckyNonce/') {
  if (extranonce.length !== EXTRANONCE_SIZE) throw new RangeError(`extranonce must be ${EXTRANONCE_SIZE} bytes`);
  const parts = [encodeHeight(height), pushData(extranonce)];
  const tagBuf = Buffer.from(tag, 'utf8');
  if (tagBuf.length) parts.push(pushData(tagBuf));
  const script = Buffer.concat(parts);
  if (script.length < 2 || script.length > 100) throw new RangeError(`coinbase scriptSig length ${script.length} out of range`);
  return script;
}

/**
 * @param {object} p
 * @param {number} p.height
 * @param {Buffer} p.extranonce          8 bytes
 * @param {{scriptPubKey:Buffer, value:bigint}[]} p.outputs   payout outputs
 * @param {string|null} [p.witnessCommitmentHex]  template.default_witness_commitment
 * @param {string} [p.tag]
 * @returns {{ txid: string, txidInternal: Buffer, legacy: Buffer, full: Buffer, hasWitness: boolean }}
 */
export function buildCoinbase({ height, extranonce, outputs, witnessCommitmentHex = null, tag }) {
  const scriptSig = buildScriptSig(height, extranonce, tag);
  const input = Buffer.concat([
    Buffer.alloc(32, 0),            // prevout hash: null
    u32LE(0xffffffff),              // prevout index
    varBytes(scriptSig),
    u32LE(0xffffffff),              // sequence
  ]);

  const outs = outputs.map((o) => ({ scriptPubKey: Buffer.from(o.scriptPubKey), value: BigInt(o.value) }));
  if (witnessCommitmentHex) outs.push({ scriptPubKey: Buffer.from(witnessCommitmentHex, 'hex'), value: 0n });
  const outBuf = Buffer.concat([
    varInt(outs.length),
    ...outs.map((o) => Buffer.concat([u64LE(o.value), varBytes(o.scriptPubKey)])),
  ]);

  const version = i32LE(2);
  const locktime = u32LE(0);
  const inBuf = Buffer.concat([varInt(1), input]);

  // Legacy (non-witness) serialization -> txid, used in the Merkle tree.
  const legacy = Buffer.concat([version, inBuf, outBuf, locktime]);
  const hasWitness = Boolean(witnessCommitmentHex);
  const full = hasWitness
    ? Buffer.concat([
        version, Buffer.from([0x00, 0x01]), inBuf, outBuf,
        varInt(1), varBytes(WITNESS_RESERVED_VALUE), // witness stack for the single input
        locktime,
      ])
    : legacy;

  const txidInternal = sha256d(legacy);
  return { txid: internalToHex(txidInternal), txidInternal, legacy, full, hasWitness, scriptSig };
}

/**
 * Split the legacy coinbase transaction around its 8-byte extranonce slot
 * for Stratum v1 `mining.notify` (coinb1 + extranonce1[4] + extranonce2[4] + coinb2).
 */
export function coinbaseParts({ height, outputs, witnessCommitmentHex = null, tag }) {
  const cb = buildCoinbase({
    height,
    extranonce: Buffer.alloc(EXTRANONCE_SIZE, 0),
    outputs,
    witnessCommitmentHex,
    tag,
  });
  const offset = 4 + 1 + 32 + 4 + varInt(cb.scriptSig.length).length + encodeHeight(height).length + 1;
  if (cb.legacy[offset - 1] !== EXTRANONCE_SIZE) {
    throw new Error('Unexpected coinbase extranonce offset');
  }
  return {
    coinbase1: cb.legacy.subarray(0, offset),
    coinbase2: cb.legacy.subarray(offset + EXTRANONCE_SIZE),
  };
}
