/**
 * Preflight check against a live bitcoind node.
 * Connects via loadConfig(), checks sync/chain status, pulls a real block
 * template, builds a full N-participant (0% fee) coinbase block, and
 * validates it against bitcoind using BIP23 `getblocktemplate` `mode: "proposal"`.
 */
import { randomBytes } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createRpcClient } from '../src/rpc.js';
import { createMockRpc } from '../src/mockRpc.js';
import { createJob } from '../src/bitcoin/job.js';
import { decodeAddress } from '../shared/address.js';

const DEFAULT_TEST_ADDRS = {
  mainnet: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
  testnet: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  testnet4: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  signet: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  regtest: 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
};

const config = loadConfig();
const rpc = config.rpc.mock ? createMockRpc() : createRpcClient(config.rpc);
const sampleAddr = decodeAddress(
  process.env.TEST_ADDRESS || process.env.OPERATOR_ADDRESS || DEFAULT_TEST_ADDRS[config.network],
  config.network,
);

console.log(`LuckyNonce node preflight`);
console.log(`  network  : ${config.network}${config.rpc.mock ? ' (MOCK)' : ''}`);
console.log(`  rpc      : ${config.rpc.url}`);
console.log(`  capacity : ${config.roomCapacity} (0% site fee)`);

const info = await rpc.getBlockchainInfo();
console.log(`  node     : chain=${info.chain} blocks=${info.blocks} headers=${info.headers ?? '?'} ibd=${Boolean(info.initialblockdownload)}`);

const expected = config.network === 'mainnet' ? ['main']
  : config.network === 'testnet' ? ['test', 'testnet4']
  : [config.network];
if (info.chain && !expected.includes(info.chain)) {
  console.error(`FAIL: node is on "${info.chain}" but BITCOIN_NETWORK=${config.network}`);
  process.exit(1);
}
if (info.initialblockdownload) {
  console.error(`WAIT: node is still in initial block download (${((info.verificationprogress || 0) * 100).toFixed(2)}%)`);
  process.exit(2);
}

const template = await rpc.getBlockTemplate();
const participants = Array.from({ length: config.roomCapacity }, () => ({
  address: sampleAddr.address,
  scriptPubKey: Buffer.from(sampleAddr.scriptPubKey),
}));

const job = createJob({
  id: 'preflight-1',
  template,
  participants,
  tag: config.coinbaseTag,
  extranoncePrefix: randomBytes(4),
});

const proposalRes = await rpc.proposeBlock(job.proposalBlockHex(0));
const btc = (sats) => (Number(sats) / 1e8).toFixed(8);

console.log(`  template : height=${job.height} txs=${job.txCount} (trimmed=${job.trimmedCount}) weight=${job.weight}/${job.weightLimit}`);
console.log(`  reward   : total=${btc(job.split.totalSats)} BTC (fees=${btc(job.feesSats)} BTC)`);
console.log(`  split    : ${config.roomCapacity} users x ${btc(job.split.shareSats)} BTC (0% site fee)`);
console.log(`  outputs  : ${job.outputCount} total coinbase outputs`);

const signetOk = config.network === 'signet' && proposalRes === 'bad-signet-blksig';
if (proposalRes !== null && proposalRes !== undefined && !signetOk) {
  console.error(`FAIL: bitcoind rejected block proposal: ${proposalRes}`);
  process.exit(1);
}

if (signetOk) {
  console.log('PASS (Signet): coinbase, Merkle root, and weight passed; only Signet authority block signature is missing as expected on public Signet.');
} else {
  console.log('PASS: bitcoind accepted the shared-coinbase block proposal under live consensus rules.');
}
