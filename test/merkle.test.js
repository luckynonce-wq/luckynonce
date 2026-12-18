import { test } from 'node:test';
import assert from 'node:assert/strict';
import { merkleRoot, coinbaseMerkleBranch, rootFromBranch } from '../src/bitcoin/merkle.js';
import { hexToInternal, internalToHex, sha256d } from '../src/bitcoin/bytes.js';

// Mainnet block 100000 (4 transactions)
const BLOCK_100000_TXIDS = [
  '8c14f0db3df150123e6f3dbbf30f8b955a8249b62ac1d1ff16284aefa3d06d87',
  'fff2525b8931402dd09222c50775608f75787bd2b87e56995a7bdd30f79702c4',
  '6359f0868171b1d194cbee1af2f16ea598ae8fad666d9b012c8ed2b79a236ec4',
  'e9a66845e05d5abc0ad04ec80f774a7e585c6e8db975962d069a522137b80c1d',
];
const BLOCK_100000_ROOT = 'f3e94742aca4b5ef85488dc37c06c3282295ffec960994b2c0d5ac2a25a95766';

test('merkle root of mainnet block 100000', () => {
  const root = merkleRoot(BLOCK_100000_TXIDS.map(hexToInternal));
  assert.equal(internalToHex(root), BLOCK_100000_ROOT);
});

test('single-tx merkle root equals the txid (genesis block)', () => {
  const genesisTxid = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';
  assert.equal(internalToHex(merkleRoot([hexToInternal(genesisTxid)])), genesisTxid);
});

test('odd number of leaves duplicates the last hash', () => {
  const [a, b, c] = BLOCK_100000_TXIDS.slice(0, 3).map(hexToInternal);
  const ab = sha256d(Buffer.concat([a, b]));
  const cc = sha256d(Buffer.concat([c, c]));
  assert.deepEqual(merkleRoot([a, b, c]), sha256d(Buffer.concat([ab, cc])));
});

test('coinbase branch folding matches full recomputation for 1..17 txs', () => {
  for (let n = 1; n <= 17; n++) {
    const leaves = Array.from({ length: n }, (_, i) => sha256d(Buffer.from([i, n])));
    const branch = coinbaseMerkleBranch(leaves.slice(1));
    assert.deepEqual(rootFromBranch(leaves[0], branch), merkleRoot(leaves), `n=${n}`);
  }
});

test('branch for block 100000 reproduces the real root', () => {
  const leaves = BLOCK_100000_TXIDS.map(hexToInternal);
  const branch = coinbaseMerkleBranch(leaves.slice(1));
  assert.equal(branch.length, 2);
  assert.equal(internalToHex(rootFromBranch(leaves[0], branch)), BLOCK_100000_ROOT);
});
