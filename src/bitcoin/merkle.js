// SPDX-License-Identifier: MIT
/**
 * Merkle root computation (Bitcoin style: duplicate the last hash on odd levels).
 * All hashes here are INTERNAL byte order (as hashed), not display order.
 */
import { sha256d } from './bytes.js';

/** @param {Buffer[]} hashes internal-order txids, coinbase first */
export function merkleRoot(hashes) {
  if (!hashes.length) throw new Error('merkleRoot requires at least one hash');
  let level = hashes.map((h) => Buffer.from(h));
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256d(Buffer.concat([level[i], level[i + 1]])));
    level = next;
  }
  return level[0];
}

/**
 * Merkle branch for the coinbase (index 0): the sibling hashes needed to fold
 * a new coinbase txid up to the root. Lets us recompute the root per
 * extranonce in O(log n) instead of rehashing every transaction.
 * @param {Buffer[]} otherTxids internal-order txids of the non-coinbase txs
 */
export function coinbaseMerkleBranch(otherTxids) {
  const branch = [];
  let level = [null, ...otherTxids.map((h) => Buffer.from(h))];
  while (level.length > 1) {
    if (level.length % 2 === 1) level.push(level[level.length - 1]);
    branch.push(level[1]);
    const next = [null];
    for (let i = 2; i < level.length; i += 2) next.push(sha256d(Buffer.concat([level[i], level[i + 1]])));
    level = next;
  }
  return branch;
}

/** Fold a coinbase txid through a branch from `coinbaseMerkleBranch`. */
export function rootFromBranch(coinbaseTxid, branch) {
  let h = Buffer.from(coinbaseTxid);
  for (const sib of branch) h = sha256d(Buffer.concat([h, sib]));
  return h;
}
