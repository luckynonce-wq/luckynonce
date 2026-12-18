// SPDX-License-Identifier: MIT
/**
 * A "job" binds one getblocktemplate result to one locked participant set.
 * Payout outputs are fixed for the job; each extranonce yields a distinct
 * coinbase txid -> Merkle root -> header search space of 2^32 nonces.
 */
import { buildCoinbase, coinbaseParts, computeWitnessCommitment, EXTRANONCE_SIZE } from './coinbase.js';
import { coinbaseMerkleBranch, rootFromBranch } from './merkle.js';
import { serializeHeader, headerHash, bitsToTarget, targetToHex, meetsTarget } from './header.js';
import { serializeBlock } from './block.js';
import { buildPayoutOutputs } from './split.js';
import { hexToInternal, varInt } from './bytes.js';

export const VERSION_ROLLING_MASK = 0x1fffe000;
const HEX_8_RE = /^[0-9a-f]{8}$/i;

/** Convert 64-char display prevHash into Stratum v1 word-reversed hex. */
export function prevHashForStratum(displayPrevHashHex) {
  const chunks = displayPrevHashHex.match(/.{8}/g);
  if (!chunks || chunks.length !== 8) throw new Error('prevHash must be 64 hex chars');
  return chunks.reverse().join('');
}

/**
 * @param {object} p
 * @param {string} p.id
 * @param {object} p.template       raw getblocktemplate result
 * @param {{address:string, scriptPubKey:Buffer}[]} p.participants
 * @param {string} [p.tag]
 * @param {Buffer} [p.extranoncePrefix] 4 bytes unique to this job (avoids txid reuse across jobs)
 */
export function createJob({ id, template, participants, tag, extranoncePrefix }) {
  const txs = [...(template.transactions || [])];
  let coinbaseValue = BigInt(template.coinbasevalue);
  const weightLimit = template.weightlimit || 4_000_000;
  let witnessCommitmentHex = template.default_witness_commitment || null;

  let { split, outputs } = buildPayoutOutputs(coinbaseValue, participants);

  const probe = buildCoinbase({
    height: template.height,
    extranonce: Buffer.alloc(EXTRANONCE_SIZE, 0),
    outputs,
    witnessCommitmentHex,
    tag,
  });
  const coinbaseWeight = probe.legacy.length * 3 + probe.full.length;
  const txWeight = (t) => t.weight || (t.data.length / 2) * 4;
  let txWeightSum = txs.reduce((a, t) => a + txWeight(t), 0);
  const blockWeight = () => 320 + varInt(1 + txs.length).length * 4 + coinbaseWeight + txWeightSum;

  let trimmed = false;
  while (txs.length > 0 && blockWeight() > weightLimit) {
    const dropped = txs.pop();
    txWeightSum -= txWeight(dropped);
    coinbaseValue -= BigInt(dropped.fee || 0);
    trimmed = true;
  }

  if (trimmed) {
    ({ split, outputs } = buildPayoutOutputs(coinbaseValue, participants));
    if (witnessCommitmentHex) {
      witnessCommitmentHex = computeWitnessCommitment(txs.map((t) => hexToInternal(t.hash)));
    }
  }

  const otherTxids = txs.map((t) => hexToInternal(t.txid || t.hash));
  const branch = coinbaseMerkleBranch(otherTxids);
  const target = template.target ? BigInt('0x' + template.target) : bitsToTarget(template.bits);
  const time = Math.max(template.curtime, template.mintime || 0);
  const prefix = extranoncePrefix || Buffer.alloc(4, 0);
  const coinbaseCache = new Map();
  let stratumCache = null;
  const finalWeight = blockWeight();
  const trimmedCount = (template.transactions?.length || 0) - txs.length;
  const outputCount = outputs.length + (witnessCommitmentHex ? 1 : 0);

  function extranonceFor(index) {
    const en = Buffer.alloc(EXTRANONCE_SIZE);
    prefix.copy(en, 0, 0, 4);
    en.writeUInt32BE(index >>> 0, 4);
    return en;
  }

  function coinbaseFor(index) {
    let cb = coinbaseCache.get(index);
    if (!cb) {
      cb = buildCoinbase({
        height: template.height,
        extranonce: extranonceFor(index),
        outputs,
        witnessCommitmentHex,
        tag,
      });
      cb.merkleRoot = rootFromBranch(cb.txidInternal, branch);
      if (coinbaseCache.size > 5000) coinbaseCache.clear();
      coinbaseCache.set(index, cb);
    }
    return cb;
  }

  function headerWith({ version = template.version, merkleRoot, headerTime = time, nonce }) {
    return serializeHeader({
      version,
      prevHash: template.previousblockhash,
      merkleRoot,
      time: headerTime,
      bits: template.bits,
      nonce,
    });
  }

  function header(index, nonce) {
    return headerWith({ merkleRoot: coinbaseFor(index).merkleRoot, nonce });
  }

  function stratumParams() {
    if (!stratumCache) {
      const parts = coinbaseParts({ height: template.height, outputs, witnessCommitmentHex, tag });
      stratumCache = {
        jobId: id,
        prevhash: prevHashForStratum(template.previousblockhash),
        coinb1: parts.coinbase1.toString('hex'),
        coinb2: parts.coinbase2.toString('hex'),
        merkleBranch: branch.map((b) => b.toString('hex')),
        version: (template.version >>> 0).toString(16).padStart(8, '0'),
        nbits: template.bits,
        ntime: (time >>> 0).toString(16).padStart(8, '0'),
      };
    }
    return stratumCache;
  }

  function checkStratum({ extranonce1Hex, extranonce2Hex, ntimeHex, nonceHex, versionBitsHex = null, versionMask = 0 }) {
    if (!HEX_8_RE.test(extranonce1Hex || '') || !HEX_8_RE.test(extranonce2Hex || '')) {
      return { error: 'bad-extranonce' };
    }
    if (!HEX_8_RE.test(ntimeHex || '')) return { error: 'bad-ntime' };
    if (!HEX_8_RE.test(nonceHex || '')) return { error: 'bad-nonce' };

    const headerTime = Number.parseInt(ntimeHex, 16) >>> 0;
    const minTime = Number(template.mintime || 0);
    if (headerTime < minTime || headerTime > time + 7200) {
      return { error: 'ntime-out-of-range' };
    }
    const nonce = Number.parseInt(nonceHex, 16) >>> 0;

    let effectiveVersion = template.version >>> 0;
    if (versionBitsHex !== null && versionBitsHex !== undefined && versionBitsHex !== '') {
      if (!HEX_8_RE.test(versionBitsHex)) return { error: 'bad-version-bits' };
      const vb = Number.parseInt(versionBitsHex, 16) >>> 0;
      const mask = versionMask >>> 0;
      if ((vb & ~mask) !== 0) return { error: 'disallowed-version-bits' };
      effectiveVersion = ((effectiveVersion & ~mask) | (vb & mask)) >>> 0;
    }

    const extranonce = Buffer.from(extranonce1Hex + extranonce2Hex, 'hex');
    const cb = buildCoinbase({ height: template.height, extranonce, outputs, witnessCommitmentHex, tag });
    const merkleRoot = rootFromBranch(cb.txidInternal, branch);
    const h = headerWith({ version: effectiveVersion | 0, merkleRoot, headerTime, nonce });
    const hash = headerHash(h);
    const valid = meetsTarget(hash, target);
    return {
      hash,
      valid,
      blockHex: valid ? serializeBlock(h, cb.full, txs.map((t) => t.data)) : undefined,
      ntime: headerTime,
      nonce,
      version: effectiveVersion,
    };
  }

  return {
    id,
    template,
    version: template.version,
    height: template.height,
    prevHash: template.previousblockhash,
    bits: template.bits,
    time,
    target,
    targetHex: targetToHex(target),
    split,
    outputs,
    txs,
    txCount: txs.length + 1,
    feesSats: txs.reduce((a, t) => a + BigInt(t.fee || 0), 0n),
    weight: finalWeight,
    weightLimit,
    trimmedCount,
    outputCount,
    consensusVerified: null,

    extranonceHex(index) {
      return extranonceFor(index).toString('hex');
    },

    /** 76-byte header without nonce, as hex, for browser workers. */
    headerPrefixHex(index) {
      return header(index, 0).subarray(0, 76).toString('hex');
    },

    /** Full serialized block (nonce = 0) for BIP23 `mode: "proposal"` consensus checking. */
    proposalBlockHex(index = 0) {
      return serializeBlock(header(index, 0), coinbaseFor(index).full, txs.map((t) => t.data));
    },

    /** Check a candidate. Returns { hash, valid, blockHex? }. */
    check(index, nonce) {
      const h = header(index, nonce >>> 0);
      const hash = headerHash(h);
      const valid = meetsTarget(hash, target);
      return {
        hash,
        valid,
        blockHex: valid ? serializeBlock(h, coinbaseFor(index).full, txs.map((t) => t.data)) : undefined,
      };
    },

    stratumParams,
    checkStratum,
    coinbaseFor,
  };
}
