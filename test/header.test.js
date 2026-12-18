import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { serializeHeader, headerHash, bitsToTarget, targetToHex, meetsTarget, leadingZeroBits, targetToDifficulty } from '../src/bitcoin/header.js';
import { hexToInternal } from '../src/bitcoin/bytes.js';
import { sha256, sha256d, compress, IV, bytesToWordsBE, wordsToBytesBE } from '../shared/sha256.js';

const GENESIS = {
  version: 1,
  prevHash: '0'.repeat(64),
  merkleRoot: hexToInternal('4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b'),
  time: 1231006505,
  bits: '1d00ffff',
  nonce: 2083236893,
};
const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const GENESIS_HEADER_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab5f49ffff001d1dac2b7c';

// Mainnet block 100000
const B100000 = {
  version: 1,
  prevHash: '000000000002d01c1fccc21636b607dfd930d31d01c3a62104612a1719011250',
  merkleRoot: hexToInternal('f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766'),
  time: 1293623863,
  bits: '1b04864c',
  nonce: 274148111,
};
const B100000_HASH = '000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1afd33e506';

test('genesis header serializes to the known 80 bytes and hash', () => {
  const h = serializeHeader(GENESIS);
  assert.equal(h.length, 80);
  assert.equal(h.toString('hex'), GENESIS_HEADER_HEX);
  assert.equal(headerHash(h), GENESIS_HASH);
});

test('block 100000 header hash', () => {
  assert.equal(headerHash(serializeHeader(B100000)), B100000_HASH);
});

test('bits -> target', () => {
  assert.equal(targetToHex(bitsToTarget('1d00ffff')), '00000000ffff0000000000000000000000000000000000000000000000000000');
  assert.equal(targetToHex(bitsToTarget(0x207fffff)), '7fffff0000000000000000000000000000000000000000000000000000000000');
  assert.equal(targetToDifficulty(bitsToTarget('1d00ffff')), 1);
  const regtestDiff = targetToDifficulty(bitsToTarget('207fffff'));
  assert.ok(regtestDiff > 0 && Math.abs(regtestDiff - 4.656542373906925e-10) < 1e-18);
});

test('genesis meets its own target; a near-miss does not', () => {
  const target = bitsToTarget(GENESIS.bits);
  assert.ok(meetsTarget(GENESIS_HASH, target));
  const bad = headerHash(serializeHeader({ ...GENESIS, nonce: GENESIS.nonce + 1 }));
  assert.ok(!meetsTarget(bad, target));
});

test('leading zero bits', () => {
  assert.equal(leadingZeroBits(GENESIS_HASH), 43); // 10 hex zeros (40 bits) + 0x1 -> 3 more
  assert.equal(leadingZeroBits('f' + '0'.repeat(63)), 0);
  assert.equal(leadingZeroBits('0'.repeat(64)), 256);
});

// ---- browser SHA-256 implementation (used by the Web Worker) ----

test('pure-JS sha256 matches node:crypto for many lengths', () => {
  for (let len = 0; len < 200; len += 7) {
    const data = Buffer.alloc(len, 0).map((_, i) => (i * 31 + len) & 0xff);
    const expect = createHash('sha256').update(data).digest('hex');
    assert.equal(Buffer.from(sha256(data)).toString('hex'), expect, `len=${len}`);
  }
});

test('pure-JS double sha256 of genesis header gives the genesis hash', () => {
  const digest = Buffer.from(sha256d(Buffer.from(GENESIS_HEADER_HEX, 'hex')));
  assert.equal(digest.reverse().toString('hex'), GENESIS_HASH);
});

test('midstate technique used by the miner matches a full hash', () => {
  // first 64 bytes -> midstate; last 16 bytes + padding -> second block
  const header = Buffer.from(GENESIS_HEADER_HEX, 'hex');
  const mid = compress(new Uint32Array(IV), bytesToWordsBE(header.subarray(0, 64)));
  const tail = Buffer.alloc(64, 0);
  header.copy(tail, 0, 64, 80);
  tail[16] = 0x80;
  tail.writeUInt32BE(640, 60);
  const first = compress(new Uint32Array(mid), bytesToWordsBE(tail));
  const second = Buffer.alloc(64, 0);
  Buffer.from(wordsToBytesBE(first)).copy(second, 0);
  second[32] = 0x80;
  second.writeUInt32BE(256, 60);
  const out = compress(new Uint32Array(IV), bytesToWordsBE(second));
  assert.equal(Buffer.from(wordsToBytesBE(out)).reverse().toString('hex'), GENESIS_HASH);
});
