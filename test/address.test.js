import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAddress, isValidAddress } from '../shared/address.js';

test('mainnet P2PKH (satoshi genesis address)', () => {
  const a = decodeAddress('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'mainnet');
  assert.equal(a.type, 'p2pkh');
  assert.equal(a.scriptPubKeyHex, '76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac');
});

test('mainnet P2SH', () => {
  const a = decodeAddress('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'mainnet');
  assert.equal(a.type, 'p2sh');
  assert.equal(a.scriptPubKeyHex, 'a914b472a266d0bd89c13706a4132ccfb16f7c3b9fcb87');
});

test('BIP173 P2WPKH vector (case-insensitive)', () => {
  const a = decodeAddress('BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4', 'mainnet');
  assert.equal(a.type, 'p2wpkh');
  assert.equal(a.scriptPubKeyHex, '0014751e76e8199196d454941c45d1b3a323f1433bd6');
});

test('BIP173 P2WSH testnet vector', () => {
  const a = decodeAddress('tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7', 'testnet');
  assert.equal(a.type, 'p2wsh');
  assert.equal(a.scriptPubKeyHex, '00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262');
});

test('BIP350 taproot vector', () => {
  const a = decodeAddress('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', 'mainnet');
  assert.equal(a.type, 'p2tr');
  assert.equal(a.scriptPubKeyHex, '512079be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798');
});

test('regtest bech32 address', () => {
  const a = decodeAddress('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'regtest');
  assert.equal(a.scriptPubKeyHex, '0014751e76e8199196d454941c45d1b3a323f1433bd6');
});

test('testnet4 bech32 and taproot addresses', () => {
  const segwit = decodeAddress('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'testnet4');
  assert.equal(segwit.type, 'p2wpkh');
  assert.equal(segwit.scriptPubKeyHex, '0014751e76e8199196d454941c45d1b3a323f1433bd6');

  const taproot = decodeAddress('tb1pxjzy8pzjfxhj5qhacftl2cd4l7tstxukl0vpjuv527lmzjvqp5hs4ykl2e', 'testnet4');
  assert.equal(taproot.type, 'p2tr');

  assert.ok(!isValidAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'testnet4'));
});

test('rejects wrong network, bad checksum, unsafe witness versions, garbage', () => {
  assert.ok(!isValidAddress('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', 'regtest'));
  assert.ok(!isValidAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'signet'));
  assert.ok(!isValidAddress('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNb', 'mainnet'));     // checksum
  assert.ok(!isValidAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', 'mainnet')); // checksum
  // v0 program encoded with bech32m is invalid (BIP350)
  assert.ok(!isValidAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh', 'mainnet'));
  // witness v16 (anyone-can-spend today) must be rejected even though it is well-formed
  assert.ok(!isValidAddress('BC1SW50QGDZ25J', 'mainnet'));
  assert.ok(!isValidAddress('', 'mainnet'));
  assert.ok(!isValidAddress('hello world', 'mainnet'));
  assert.ok(!isValidAddress('bc1QW508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', 'mainnet')); // mixed case
});
