// SPDX-License-Identifier: MIT
/**
 * Full block serialization for `submitblock`.
 */
import { varInt } from './bytes.js';

/**
 * @param {Buffer} header80
 * @param {Buffer} coinbaseFull  coinbase in witness serialization when segwit is active
 * @param {string[]} txDataHex   `data` field of each template transaction, in order
 * @returns {string} hex
 */
export function serializeBlock(header80, coinbaseFull, txDataHex) {
  return Buffer.concat([
    header80,
    varInt(1 + txDataHex.length),
    coinbaseFull,
    ...txDataHex.map((d) => Buffer.from(d, 'hex')),
  ]).toString('hex');
}
