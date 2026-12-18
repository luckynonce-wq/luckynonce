import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSplit, buildPayoutOutputs, DUST_LIMIT_SATS } from '../src/bitcoin/split.js';

const spk = (b) => Buffer.from([0x00, 0x14, ...Buffer.alloc(20, b)]);

test('15 users (0% site fee): 100% split equally + 1-sat remainders', () => {
  const total = 312_500_000n + 12_345n; // 3.125 BTC subsidy + fees
  const s = computeSplit(total, 15);
  assert.equal(s.shares, 15);
  assert.equal(s.shareSats, total / 15n);
  assert.equal(s.remainderSats, total % 15n);
  assert.equal(s.shareSats * 15n + s.remainderSats, total);
});

test('split works for every N from 1 to 25 with 0% fee and equals total exactly', () => {
  for (const total of [5_000_000_000n, 312_500_001n, 123_456_789n]) {
    for (let n = 1; n <= 25; n++) {
      const s = computeSplit(total, n);
      assert.equal(s.shares, n);
      assert.ok(s.remainderSats < BigInt(n));
      assert.equal(s.shareSats * BigInt(n) + s.remainderSats, total);
    }
  }
});

test('single participant gets 100% of total', () => {
  const s = computeSplit(2_600_005n, 1);
  assert.equal(s.shares, 1);
  assert.equal(s.shareSats, 2_600_005n);
  assert.equal(s.remainderSats, 0n);
});

test('rejects invalid inputs and dust shares', () => {
  assert.throws(() => computeSplit(1000n, 0), RangeError);
  assert.throws(() => computeSplit(0n, 3), RangeError);
  assert.throws(() => computeSplit(DUST_LIMIT_SATS * 15n - 1n, 15), /dust/);
  assert.throws(() => computeSplit(DUST_LIMIT_SATS - 1n, 1), /dust/);
});

test('buildPayoutOutputs: participants in join order with 100% payout and remainder distributed', () => {
  const total = 26_000_001n; // 26_000_001 % 3 = 1 -> user1 gets +1 sat
  const participants = [1, 2, 3].map((i) => ({ address: `user${i}`, scriptPubKey: spk(i) }));
  const { outputs, split } = buildPayoutOutputs(total, participants);
  assert.equal(outputs.length, 3);
  assert.deepEqual(outputs.map((o) => o.address), ['user1', 'user2', 'user3']);
  assert.ok(outputs.every((o) => o.role === 'participant'));
  assert.equal(outputs[0].value, 8_666_667n);
  assert.equal(outputs[1].value, 8_666_667n);
  assert.equal(outputs[2].value, 8_666_667n);
  assert.equal(outputs.reduce((a, o) => a + o.value, 0n), total);
  assert.equal(split.shares, 3);

  const oddTotal = 10_000_001n; // % 3 = 2 -> first 2 get +1 sat
  const odd = buildPayoutOutputs(oddTotal, participants);
  assert.equal(odd.outputs[0].value, 3_333_334n);
  assert.equal(odd.outputs[1].value, 3_333_334n);
  assert.equal(odd.outputs[2].value, 3_333_333n);
  assert.equal(odd.outputs.reduce((a, o) => a + o.value, 0n), oddTotal);
});
