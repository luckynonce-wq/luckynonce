import { test } from 'node:test';
import assert from 'node:assert/strict';
import { odds, elapsed, summarizeUserBlocks } from '../public/js/format.js';

test('odds renders human-readable scales across million..quintillion', () => {
  assert.equal(odds(0, 1000), '—');
  assert.equal(odds(1000, 0), '—');
  assert.equal(odds(500_000, 1), '1 in 500,000');
  assert.equal(odds(4_500_000, 1), '1 in 4.5 million');
  assert.equal(odds(27_000_000_000, 1), '1 in 27 billion');
  assert.equal(odds(3_200_000_000_000, 1), '1 in 3.2 trillion');
  assert.equal(odds(1.9e15, 1), '1 in 1.9 quadrillion');
  assert.equal(odds(1.5e18, 1), '1 in 1.5 quintillion');
  assert.equal(odds(2.4e21, 1), '1 in 2.4 sextillion');
});

test('odds handles real mainnet difficulty scaling when changing cores/throttle', () => {
  const mainnetExpected = 134_676_186_573_114 * (2 ** 32); // ~5.784e23
  const coolSolo = odds(mainnetExpected, 500_000 * 600);      // ~1.9 quadrillion
  const allCoresSolo = odds(mainnetExpected, 30_000_000 * 600); // ~32 trillion
  assert.match(coolSolo, /^1 in .*quadrillion$/);
  assert.match(allCoresSolo, /^1 in .*trillion$/);
  assert.equal(odds(100, 200), '86.5%');
});

test('elapsed formats ticking tip age across seconds, minutes, and hours', () => {
  assert.equal(elapsed(null), '—');
  assert.equal(elapsed(undefined), '—');
  assert.equal(elapsed(Number.NaN), '—');
  assert.equal(elapsed(-5000), '0s ago');
  assert.equal(elapsed(0), '0s ago');
  assert.equal(elapsed(18_400), '18s ago');
  assert.equal(elapsed(60_000), '1m 00s ago');
  assert.equal(elapsed(263_999), '4m 23s ago');
  assert.equal(elapsed(3_665_000), '1h 01m 05s ago');
});

test('summarizeUserBlocks summarizes solo, shared payout, deduplication, and room-only blocks', () => {
  const me = 'bc1qme000000000000000000000000000000000001';
  const peer = 'bc1qpeer0000000000000000000000000000000002';

  // 0 matches with and without address
  assert.deepEqual(summarizeUserBlocks({ blocksFound: [], roomBlocks: [], address: '' }), {
    count: 0, directCount: 0, roomCount: 0, earnedSats: '0', hasAddress: false, latestKey: null,
  });
  assert.deepEqual(summarizeUserBlocks({
    blocksFound: [{ hash: 'h0', finder: peer, totalSats: '312500000', shareSats: '312500000', payouts: [{ address: peer, sats: '312500000' }] }],
    roomBlocks: [],
    address: me,
  }), {
    count: 0, directCount: 0, roomCount: 0, earnedSats: '0', hasAddress: true, latestKey: null,
  });

  // Solo block found directly by user
  const soloBlock = {
    hash: 'h1',
    height: 980100,
    finder: me,
    totalSats: '315000000',
    shareSats: '315000000',
    payouts: [{ address: me, sats: '315000000' }],
  };
  assert.deepEqual(summarizeUserBlocks({ blocksFound: [soloBlock], roomBlocks: [], address: me }), {
    count: 1, directCount: 1, roomCount: 0, earnedSats: '315000000', hasAddress: true, latestKey: 'h1',
  });

  // Shared room block found by peer where user is in payouts + deduplicated across blocksFound and roomBlocks
  const sharedBlock = {
    hash: 'h2',
    height: 980101,
    finder: peer,
    totalSats: '312500000',
    shareSats: '156250000',
    payouts: [{ address: peer, sats: '156250000' }, { address: me, sats: '156250000' }],
  };
  assert.deepEqual(summarizeUserBlocks({
    blocksFound: [soloBlock, sharedBlock],
    roomBlocks: [sharedBlock],
    address: me,
  }), {
    count: 2, directCount: 1, roomCount: 1, earnedSats: '471250000', hasAddress: true, latestKey: 'h1',
  });

  // Room block counted even when no address is entered yet
  assert.deepEqual(summarizeUserBlocks({
    blocksFound: [soloBlock, sharedBlock],
    roomBlocks: [sharedBlock],
    address: '',
  }), {
    count: 1, directCount: 0, roomCount: 1, earnedSats: '312500000', hasAddress: false, latestKey: 'h2',
  });
});
