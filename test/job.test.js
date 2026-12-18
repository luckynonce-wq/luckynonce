import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJob } from '../src/bitcoin/job.js';
import { computeWitnessCommitment } from '../src/bitcoin/coinbase.js';
import { sha256d, hexToInternal } from '../src/bitcoin/bytes.js';
import { merkleRoot } from '../src/bitcoin/merkle.js';

const spk = (b) => Buffer.from([0x00, 0x14, ...Buffer.alloc(20, b)]);
const participants25 = Array.from({ length: 25 }, (_, i) => ({ address: `u${i}`, scriptPubKey: spk(i + 1) }));

function fakeTx(seed, fee = 1000, weight = 440) {
  const raw = Buffer.alloc(weight / 4, seed);
  const txid = sha256d(raw).toString('hex');
  const wtxid = sha256d(Buffer.concat([raw, Buffer.from([seed])])).toString('hex');
  return {
    data: raw.toString('hex'),
    txid,
    hash: wtxid,
    fee,
    weight,
  };
}

test('computeWitnessCommitment matches manual BIP141 calculation', () => {
  const empty = computeWitnessCommitment([]);
  assert.equal(empty, '6a24aa21a9ed' + sha256d(Buffer.alloc(64, 0)).toString('hex'));

  const wtxids = ['11'.repeat(32), '22'.repeat(32)].map(hexToInternal);
  const wroot = merkleRoot([Buffer.alloc(32, 0), ...wtxids]);
  const expected = '6a24aa21a9ed' + sha256d(Buffer.concat([wroot, Buffer.alloc(32, 0)])).toString('hex');
  assert.equal(computeWitnessCommitment(wtxids), expected);
});

test('createJob trims tail transactions when 25-output coinbase pushes block over weightlimit', () => {
  const txs = [
    fakeTx(1, 5000, 800),
    fakeTx(2, 4000, 800),
    fakeTx(3, 3000, 800),
  ];
  const baseSubsidy = 312_500_000;
  const totalFees = 5000 + 4000 + 3000;
  const weightLimit = 5000; // coinbase with 27 outputs (~3800 WU) + 1 tx (800 WU) fits, 2+ txs exceed 5000

  const template = {
    version: 0x20000000,
    previousblockhash: 'ab'.repeat(32),
    transactions: txs,
    coinbasevalue: baseSubsidy + totalFees,
    curtime: 1_700_000_000,
    mintime: 1_699_999_000,
    bits: '1d00ffff',
    height: 900_000,
    weightlimit: weightLimit,
    default_witness_commitment: computeWitnessCommitment(txs.map((t) => hexToInternal(t.hash))),
  };

  const job = createJob({
    id: 'trim-test',
    template,
    participants: participants25,
    extranoncePrefix: Buffer.from('01020304', 'hex'),
  });

  assert.ok(job.weight <= weightLimit, `weight ${job.weight} should be <= ${weightLimit}`);
  assert.ok(job.trimmedCount > 0, 'expected tail transactions to be trimmed');

  const keptTxs = txs.slice(0, txs.length - job.trimmedCount);
  const expectedCoinbaseValue = BigInt(baseSubsidy) + keptTxs.reduce((a, t) => a + BigInt(t.fee), 0n);
  assert.equal(job.split.totalSats, expectedCoinbaseValue);
  assert.equal(job.split.shares, 25);
  assert.equal(job.split.shareSats * 25n + job.split.remainderSats, expectedCoinbaseValue);
  assert.equal(job.txCount, keptTxs.length + 1);

  // Verify the recomputed witness commitment output in the coinbase matches the kept transactions
  const expectedCommitment = computeWitnessCommitment(keptTxs.map((t) => hexToInternal(t.hash)));
  const cb = job.coinbaseFor(0);
  assert.ok(cb.full.toString('hex').includes(expectedCommitment));
});

test('proposalBlockHex starts with headerPrefixHex(0) + zero nonce bytes', () => {
  const txs = [fakeTx(7, 1200, 440)];
  const template = {
    version: 0x20000000,
    previousblockhash: 'cd'.repeat(32),
    transactions: txs,
    coinbasevalue: 312_501_200,
    curtime: 1_700_000_000,
    mintime: 1_699_999_000,
    bits: '207fffff',
    height: 10,
    weightlimit: 4_000_000,
    default_witness_commitment: computeWitnessCommitment(txs.map((t) => hexToInternal(t.hash))),
  };
  const job = createJob({ id: 'prop-test', template, participants: participants25.slice(0, 5) });
  const propHex = job.proposalBlockHex(0);
  assert.equal(propHex.slice(0, 152), job.headerPrefixHex(0));
  assert.equal(propHex.slice(152, 160), '00000000');
  assert.equal(job.extranonceHex(2), '0000000000000002');
});
