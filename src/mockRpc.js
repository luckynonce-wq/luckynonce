/**
 * In-process fake bitcoind for UI development and tests (BITCOIN_RPC_MOCK=true).
 *
 * It serves regtest-style templates (trivial target 0x207fffff), accepts
 * `submitblock` only when the header hash meets the target and builds on the
 * current tip, and can simulate "network" blocks arriving. It does NOT
 * validate transactions or the coinbase - use a real regtest bitcoind for that.
 */
import { randomBytes } from 'node:crypto';
import { sha256d, internalToHex } from './bitcoin/bytes.js';
import { bitsToTarget, headerHash, meetsTarget } from './bitcoin/header.js';

export function createMockRpc({ startHeight = 200, networkBlockEveryMs = 0, bits = '207fffff' } = {}) {
  let height = startHeight;
  let tip = randomBytes(32).toString('hex');
  let tipUpdatedAtSec = Math.floor(Date.now() / 1000);
  const target = bitsToTarget(bits);
  const accepted = [];
  let timer = null;

  // witness commitment for a block whose only witness tx is the coinbase:
  // witness merkle root = 32 zero bytes, reserved value = 32 zero bytes
  const commitment = sha256d(Buffer.alloc(64, 0));
  const witnessCommitment = '6a24aa21a9ed' + commitment.toString('hex');

  function advance(newTip) {
    tip = newTip || randomBytes(32).toString('hex');
    height += 1;
    tipUpdatedAtSec = Math.floor(Date.now() / 1000);
  }

  if (networkBlockEveryMs > 0) {
    timer = setInterval(() => advance(), networkBlockEveryMs);
    timer.unref?.();
  }

  const api = {
    accepted,
    advance,
    stop: () => timer && clearInterval(timer),
    async getBestBlockHash() { return tip; },
    async getBlockHeader(hash) { return { hash: hash || tip, height, time: tipUpdatedAtSec }; },
    async getBlockchainInfo() {
      return { chain: 'regtest', blocks: height, headers: height, bestblockhash: tip, initialblockdownload: false, verificationprogress: 1 };
    },
    async getBlockTemplate() {
      const nextHeight = height + 1;
      return {
        version: 0x20000000,
        previousblockhash: tip,
        transactions: [],
        coinbasevalue: Math.floor(5_000_000_000 / 2 ** Math.floor(nextHeight / 150)) || 5_000_000_000,
        target: target.toString(16).padStart(64, '0'),
        mintime: Math.floor(Date.now() / 1000) - 600,
        curtime: Math.floor(Date.now() / 1000),
        bits,
        height: nextHeight,
        weightlimit: 4000000,
        default_witness_commitment: witnessCommitment,
        rules: ['csv', '!segwit', 'taproot'],
      };
    },
    async proposeBlock() { return null; },
    async submitBlock(hex) {
      const header = Buffer.from(hex.slice(0, 160), 'hex');
      const prev = internalToHex(header.subarray(4, 36));
      if (prev !== tip) return 'bad-prevblk';
      const hash = headerHash(header);
      if (!meetsTarget(hash, target)) return 'high-hash';
      accepted.push({ hash, hex });
      advance(hash);
      return null;
    },
  };
  api.call = async (method, params = []) => {
    const map = { getbestblockhash: api.getBestBlockHash, getblockheader: api.getBlockHeader, getblockchaininfo: api.getBlockchainInfo, getblocktemplate: api.getBlockTemplate, submitblock: api.submitBlock };
    if (!map[method]) throw new Error(`mock RPC does not implement ${method}`);
    return map[method](...params);
  };
  return api;
}
