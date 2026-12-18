import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddress } from '../shared/address.js';
import { encodeScriptPubKey, decodeRawTransaction } from '../src/bitcoin/tx.js';
import { u32LE, i32LE, u64LE, varInt, varBytes, hexToInternal } from '../src/bitcoin/bytes.js';

const VECTORS = {
  mainnet: [
    '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
    'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
    'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
  ],
  signet: [
    'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
    '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc',
    'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
    'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',
    'tb1pxjzy8pzjfxhj5qhacftl2cd4l7tstxukl0vpjuv527lmzjvqp5hs4ykl2e',
  ],
  regtest: [
    'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
  ],
};

test('encodeScriptPubKey round-trips all supported address types across networks', () => {
  for (const [network, addrs] of Object.entries(VECTORS)) {
    for (const addr of addrs) {
      const dec = decodeAddress(addr, network);
      const enc = encodeScriptPubKey(dec.scriptPubKey, network);
      assert.equal(enc.address, addr);
      assert.equal(enc.type, dec.type);
    }
  }
});

test('encodeScriptPubKey decodes OP_RETURN ASCII and binary payloads', () => {
  const msg = Buffer.from('LuckyNonce!');
  const spkAscii = Buffer.concat([Buffer.from([0x6a, msg.length]), msg]);
  assert.deepEqual(encodeScriptPubKey(spkAscii, 'mainnet'), {
    address: null,
    type: 'op_return',
    label: 'OP_RETURN "LuckyNonce!"',
  });

  const bin = Buffer.from([0xaa, 0xbb, 0x00, 0x01]);
  const spkBin = Buffer.concat([Buffer.from([0x6a, bin.length]), bin]);
  assert.deepEqual(encodeScriptPubKey(spkBin, 'mainnet'), {
    address: null,
    type: 'op_return',
    label: 'OP_RETURN (5B)',
  });
});

test('decodeRawTransaction parses legacy and SegWit transactions accurately', () => {
  const prevTxid = 'ab'.repeat(32);
  const to1 = decodeAddress('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'signet');
  const to2 = decodeAddress('tb1pxjzy8pzjfxhj5qhacftl2cd4l7tstxukl0vpjuv527lmzjvqp5hs4ykl2e', 'signet');

  // Legacy transaction (1 input, 2 outputs)
  const legacyRaw = Buffer.concat([
    i32LE(2),
    varInt(1),
    hexToInternal(prevTxid), u32LE(3), varBytes(Buffer.from([0x00])), u32LE(0xffffffff),
    varInt(2),
    u64LE(125_000n), varBytes(Buffer.from(to1.scriptPubKey)),
    u64LE(375_000n), varBytes(Buffer.from(to2.scriptPubKey)),
    u32LE(0),
  ]);
  const decLegacy = decodeRawTransaction(legacyRaw.toString('hex'), 'signet');
  assert.equal(decLegacy.segwit, false);
  assert.equal(decLegacy.vin.length, 1);
  assert.equal(decLegacy.vin[0].prevTxid, prevTxid);
  assert.equal(decLegacy.vin[0].vout, 3);
  assert.equal(decLegacy.vin[0].coinbase, false);
  assert.equal(decLegacy.vout.length, 2);
  assert.equal(decLegacy.vout[0].address, to1.address);
  assert.equal(decLegacy.vout[0].valueSats, '125000');
  assert.equal(decLegacy.vout[1].address, to2.address);
  assert.equal(decLegacy.vout[1].valueSats, '375000');
  assert.equal(decLegacy.totalOutSats, '500000');

  // SegWit transaction (marker/flag 0x00 0x01 + witness stack)
  const segwitRaw = Buffer.concat([
    i32LE(2),
    Buffer.from([0x00, 0x01]),
    varInt(1),
    hexToInternal(prevTxid), u32LE(1), varBytes(Buffer.alloc(0)), u32LE(0xfffffffd),
    varInt(1),
    u64LE(900_000n), varBytes(Buffer.from(to2.scriptPubKey)),
    varInt(1), // witness stack item count for input 0
    varBytes(Buffer.alloc(64, 0x55)), // schnorr signature
    u32LE(335500),
  ]);
  const decSegwit = decodeRawTransaction(segwitRaw, 'signet');
  assert.equal(decSegwit.segwit, true);
  assert.equal(decSegwit.locktime, 335500);
  assert.equal(decSegwit.vin[0].prevTxid, prevTxid);
  assert.equal(decSegwit.vin[0].vout, 1);
  assert.equal(decSegwit.vout[0].address, to2.address);
  assert.equal(decSegwit.vout[0].valueSats, '900000');
  assert.equal(decSegwit.totalOutSats, '900000');
});
