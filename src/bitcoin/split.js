// SPDX-License-Identifier: MIT
/**
 * Payout split (0% site fee):
 *   - 100% of `coinbasevalue` (subsidy + fees) is split equally among the N
 *     participants (1 / N each).
 *   - Any integer-satoshi division remainder (< N sats) is distributed +1 sat
 *     each to the first `remainderSats` participants in join order so the
 *     coinbase claims every satoshi cleanly without burning value.
 */

/** Smallest output we will create. 546 sats is the conservative P2PKH dust limit. */
export const DUST_LIMIT_SATS = 546n;

/**
 * @param {bigint|number} totalSats  template.coinbasevalue (subsidy + fees)
 * @param {number} participantCount  N (>= 1)
 * @returns {{ shareSats: bigint, remainderSats: bigint, shares: number, totalSats: bigint }}
 */
export function computeSplit(totalSats, participantCount) {
  const total = BigInt(totalSats);
  const n = Number(participantCount);
  if (!Number.isInteger(n) || n < 1) throw new RangeError('participantCount must be an integer >= 1');
  if (total <= 0n) throw new RangeError('totalSats must be positive');

  const shareSats = total / BigInt(n);
  const remainderSats = total - shareSats * BigInt(n);

  if (shareSats < DUST_LIMIT_SATS) {
    throw new RangeError(`Share is below the dust limit (${DUST_LIMIT_SATS})`);
  }
  return {
    totalSats: total,
    shares: n,
    shareSats,
    remainderSats,
  };
}

/**
 * Build the ordered list of payout outputs (participants in join order, 0% site fee).
 * @param {bigint|number} totalSats
 * @param {{address:string, scriptPubKey:Buffer}[]} participants
 */
export function buildPayoutOutputs(totalSats, participants) {
  const split = computeSplit(totalSats, participants.length);
  const outputs = participants.map((p, i) => ({
    role: 'participant',
    address: p.address,
    scriptPubKey: Buffer.from(p.scriptPubKey),
    value: split.shareSats + (BigInt(i) < split.remainderSats ? 1n : 0n),
  }));
  const sum = outputs.reduce((a, o) => a + o.value, 0n);
  if (sum !== BigInt(totalSats)) throw new Error('BUG: payout outputs do not match coinbase value');
  return { split, outputs };
}
