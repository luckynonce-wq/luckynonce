import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCoinbase, encodeHeight, buildScriptSig, scriptNum } from '../src/bitcoin/coinbase.js';
import { buildPayoutOutputs } from '../src/bitcoin/split.js';
import { sha256d, internalToHex } from '../src/bitcoin/bytes.js';

/** Minimal tx parser used to check our serialization round-trips. */
function parseTx(buf) {
  let o = 0;
  const rd = (n) => { const s = buf.subarray(o, o + n); o += n; return s; };
  const vi = () => { const f = buf[o++]; if (f < 0xfd) return f; if (f === 0xfd) { const v = buf.readUInt16LE(o); o += 2; return v; } const v = buf.readUInt32LE(o); o += 4; return v; };
  const version = buf.readInt32LE(0); o = 4;
  let segwit = false;
  if (buf[o] === 0 && buf[o + 1] === 1) { segwit = true; o += 2; }
  const ins = [];
  for (let i = vi(); i > 0; i--) ins.push({ prev: rd(32), index: rd(4).readUInt32LE(), script: rd(vi()), seq: rd(4).readUInt32LE() });
  const outs = [];
  for (let i = vi(); i > 0; i--) { const value = rd(8).readBigUInt64LE(); outs.push({ value, script: rd(vi()) }); }
  const witness = [];
  if (segwit) for (const _ of ins) { const items = []; for (let i = vi(); i > 0; i--) items.push(rd(vi())); witness.push(items); }
  const locktime = rd(4).readUInt32LE();
  assert.equal(o, buf.length, 'trailing bytes');
  return { version, segwit, ins, outs, witness, locktime };
}

const spk = (b) => Buffer.from([0x00, 0x14, ...Buffer.alloc(20, b)]);
const participants = Array.from({ length: 15 }, (_, i) => ({ address: `u${i}`, scriptPubKey: spk(i + 1) }));
const COMMITMENT = '6a24aa21a9ed' + 'ab'.repeat(32);

test('BIP34 height encoding matches Bitcoin Core CScript() << height', () => {
  assert.equal(encodeHeight(0).toString('hex'), '00');
  assert.equal(encodeHeight(1).toString('hex'), '51');
  assert.equal(encodeHeight(16).toString('hex'), '60');
  assert.equal(encodeHeight(17).toString('hex'), '0111');
  assert.equal(encodeHeight(127).toString('hex'), '017f');
  assert.equal(encodeHeight(128).toString('hex'), '028000');   // sign bit needs extra byte
  assert.equal(encodeHeight(255).toString('hex'), '02ff00');
  assert.equal(encodeHeight(256).toString('hex'), '020001');
  assert.equal(encodeHeight(840000).toString('hex'), '0340d10c');
  assert.equal(scriptNum(0x7fffff).toString('hex'), 'ffff7f');
});

test('scriptSig stays within consensus limits', () => {
  const s = buildScriptSig(900000, Buffer.alloc(8, 1), '/LuckyNonce/');
  assert.ok(s.length >= 2 && s.length <= 100);
  assert.throws(() => buildScriptSig(1, Buffer.alloc(8), 'x'.repeat(95)), /out of range/);
  assert.throws(() => buildScriptSig(1, Buffer.alloc(4)), /extranonce/);
});

test('coinbase with 15 users (0% fee) + witness commitment round-trips', () => {
  const total = 312_500_000n + 98_765n;
  const { outputs, split } = buildPayoutOutputs(total, participants);
  const cb = buildCoinbase({ height: 900_001, extranonce: Buffer.from('0102030400000007', 'hex'), outputs, witnessCommitmentHex: COMMITMENT });

  const tx = parseTx(cb.full);
  assert.equal(tx.version, 2);
  assert.ok(tx.segwit);
  assert.equal(tx.ins.length, 1);
  assert.ok(tx.ins[0].prev.equals(Buffer.alloc(32)));
  assert.equal(tx.ins[0].index, 0xffffffff);
  assert.ok(tx.ins[0].script.subarray(0, 4).equals(encodeHeight(900_001)), 'BIP34 height prefix');
  assert.ok(tx.ins[0].script.includes(Buffer.from('0102030400000007', 'hex')), 'extranonce present');
  assert.deepEqual(tx.witness, [[Buffer.alloc(32)]]);

  assert.equal(tx.outs.length, 16); // 15 users + commitment (no operator output)
  tx.outs.slice(0, 15).forEach((o, i) => {
    const expected = split.shareSats + (BigInt(i) < split.remainderSats ? 1n : 0n);
    assert.equal(o.value, expected);
    assert.ok(o.script.equals(spk(i + 1)));
  });
  assert.equal(tx.outs[15].value, 0n);
  assert.equal(tx.outs[15].script.toString('hex'), COMMITMENT);
  assert.equal(tx.outs.reduce((a, o) => a + o.value, 0n), total);

  // txid is computed over the legacy (non-witness) serialization
  const legacy = parseTx(cb.legacy);
  assert.ok(!legacy.segwit);
  assert.equal(cb.txid, internalToHex(sha256d(cb.legacy)));
  assert.notEqual(cb.txid, internalToHex(sha256d(cb.full)));
});

test('without a witness commitment the coinbase is legacy-serialized', () => {
  const { outputs } = buildPayoutOutputs(5_000_000_000n, participants.slice(0, 5));
  const cb = buildCoinbase({ height: 5, extranonce: Buffer.alloc(8), outputs });
  assert.ok(!cb.hasWitness);
  assert.ok(cb.full.equals(cb.legacy));
  assert.equal(parseTx(cb.full).outs.length, 5);
});

test('different extranonces -> different txids, identical outputs', () => {
  const { outputs } = buildPayoutOutputs(5_000_000_000n, participants.slice(0, 3));
  const a = buildCoinbase({ height: 500, extranonce: Buffer.from('0000000000000000', 'hex'), outputs, witnessCommitmentHex: COMMITMENT });
  const b = buildCoinbase({ height: 500, extranonce: Buffer.from('0000000000000001', 'hex'), outputs, witnessCommitmentHex: COMMITMENT });
  assert.notEqual(a.txid, b.txid);
  assert.deepEqual(parseTx(a.full).outs, parseTx(b.full).outs);
});

// Genesis coinbase: our sha256d over the real serialized tx must equal the genesis merkle root.
test('genesis coinbase txid sanity check', () => {
  const genesisTx = Buffer.from(
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff4d04ffff001d0104455468652054696d65732030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac00000000',
    'hex');
  assert.equal(internalToHex(sha256d(genesisTx)), '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b');
  assert.equal(parseTx(genesisTx).outs[0].value, 5_000_000_000n);
});
