import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync as existsSyncFs, readFileSync as readFileSyncFs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRpcClient } from '../src/rpc.js';
import { RoomManager } from '../src/roomManager.js';
import { createServer } from '../src/server.js';
import { createStratumServer } from '../src/stratum.js';
import { loadConfig } from '../src/config.js';
import { decodeAddress } from '../shared/address.js';
import { compress, IV, bytesToWordsBE, sha256d } from '../shared/sha256.js';
import { computeWitnessCommitment } from '../src/bitcoin/coinbase.js';
import { hexToInternal } from '../src/bitcoin/bytes.js';
import { bitsToTarget, targetToHex } from '../src/bitcoin/header.js';
import { rootFromBranch } from '../src/bitcoin/merkle.js';

const BITCOIND_DIR = process.env.BITCOIND_DIR;
const quiet = { info() {}, warn() {}, error() {} };

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const bswap = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) >>> 0;
const hex8 = (x) => (x >>> 0).toString(16).padStart(8, '0');

function mineWithPureJsMidstate(work) {
  const prefix = Buffer.from(work.headerPrefix, 'hex');
  const targetWords = bytesToWordsBE(Buffer.from(work.target, 'hex'));
  const midstate = compress(new Uint32Array(IV), bytesToWordsBE(prefix.subarray(0, 64)));

  const tail = new Uint32Array(16);
  const t = bytesToWordsBE(prefix.subarray(64, 76));
  tail[0] = t[0]; tail[1] = t[1]; tail[2] = t[2];
  tail[4] = 0x80000000; tail[15] = 640;

  const second = new Uint32Array(16);
  second[8] = 0x80000000; second[15] = 256;

  const s1 = new Uint32Array(8);
  const s2 = new Uint32Array(8);
  const w = new Uint32Array(64);
  const t0w = targetWords[0];

  const end = work.nonceStart + work.nonceCount;
  for (let nonce = work.nonceStart >>> 0; nonce < end; nonce++) {
    tail[3] = bswap(nonce);
    s1.set(midstate);
    compress(s1, tail, 0, w);
    for (let i = 0; i < 8; i++) second[i] = s1[i];
    s2.set(IV);
    compress(s2, second, 0, w);

    const d0 = bswap(s2[7]);
    if (d0 <= t0w) {
      let ok = true;
      for (let i = 0; i < 8; i++) {
        const d = bswap(s2[7 - i]);
        if (d < targetWords[i]) break;
        if (d > targetWords[i]) { ok = false; break; }
      }
      if (ok) {
        const hash = Array.from({ length: 8 }, (_, i) => hex8(bswap(s2[7 - i]))).join('');
        return { nonce, hash };
      }
    }
  }
  throw new Error('Failed to find nonce in work unit');
}

test('full end-to-end mining & coinbase split against real bitcoind -regtest', { skip: !BITCOIND_DIR && 'Set BITCOIND_DIR to run regtest integration' }, async () => {
  const datadir = await mkdtemp(join(tmpdir(), 'ln-regtest-'));
  const rpcPort = await getFreePort();
  const bitcoindBin = join(BITCOIND_DIR, 'bitcoind');
  const child = spawn(bitcoindBin, [
    '-regtest',
    `-datadir=${datadir}`,
    `-rpcport=${rpcPort}`,
    '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1',
    '-rpcuser=ln',
    '-rpcpassword=ln',
    '-fallbackfee=0.0002',
    '-server=1',
    '-listen=0',
    '-printtoconsole=0',
  ], { stdio: 'ignore' });

  const rpc = createRpcClient({
    url: `http://127.0.0.1:${rpcPort}`,
    user: 'ln',
    password: 'ln',
    timeoutMs: 10_000,
  });

  let room = null;
  try {
    // Wait for bitcoind RPC readiness
    for (let i = 0; i < 75; i++) {
      try {
        await rpc.getBlockchainInfo();
        break;
      } catch {
        if (i === 74) throw new Error('bitcoind did not become ready in time');
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    await rpc.call('createwallet', ['miner']);
    const minerAddr = await rpc.call('getnewaddress', ['', 'bech32']);
    await rpc.call('generatetoaddress', [101, minerAddr]);

    // Operator (bech32m / taproot) + 5 participants across all 4 address types
    const operatorAddr = await rpc.call('getnewaddress', ['operator', 'bech32m']);
    const participants = [
      await rpc.call('getnewaddress', ['p1', 'legacy']),
      await rpc.call('getnewaddress', ['p2', 'p2sh-segwit']),
      await rpc.call('getnewaddress', ['p3', 'bech32']),
      await rpc.call('getnewaddress', ['p4', 'bech32m']),
      await rpc.call('getnewaddress', ['p5', 'bech32']),
    ];

    // Broadcast a real transaction into mempool so template has transactions + fees
    const txid = await rpc.call('sendtoaddress', [participants[2], 1.5]);
    assert.ok(txid);

    const config = loadConfig({
      BITCOIN_NETWORK: 'regtest',
      BITCOIN_RPC_URL: `http://127.0.0.1:${rpcPort}`,
      BITCOIN_RPC_USER: 'ln',
      BITCOIN_RPC_PASSWORD: 'ln',
      OPERATOR_ADDRESS: operatorAddr,
      ROOM_CAPACITY: '5',
      ROUND_SECONDS: '600',
      LOBBY_SECONDS: '30',
      MAX_JOINS_PER_IP_PER_ROUND: '10',
      STATE_FILE: join(datadir, 'state.json'),
    }, { dotenv: false });

    room = new RoomManager({ config, rpc, logger: quiet });
    await room.pollTip();

    for (let i = 0; i < participants.length; i++) {
      await room.join(participants[i], `10.0.0.${i + 1}`);
    }
    await room.lockAndStart();
    assert.equal(room.round.phase, 'mining');
    const jobBefore = room.round.job;
    assert.ok(jobBefore.txCount >= 2, 'expected mempool tx in block template');
    assert.ok(jobBefore.feesSats > 0n, 'expected non-zero fee in block template');

    // Verify our computeWitnessCommitment matches Bitcoin Core 32.1's default_witness_commitment byte-for-byte
    const coreCommitment = jobBefore.template.default_witness_commitment;
    const ourCommitment = computeWitnessCommitment(jobBefore.template.transactions.map((t) => hexToInternal(t.hash)));
    assert.equal(ourCommitment, coreCommitment, 'witness commitment must match bitcoind 32.1');

    // Verify BIP23 mode="proposal" accepts our constructed candidate block before any PoW
    const proposalRes = await rpc.proposeBlock(jobBefore.proposalBlockHex(0));
    assert.equal(proposalRes, null, `bitcoind rejected block proposal: ${proposalRes}`);

    const expectedTotalSats = BigInt(jobBefore.template.coinbasevalue);
    const expectedShareSats = expectedTotalSats / 5n;
    const expectedRemSats = expectedTotalSats % 5n;

    const work = room.getWork();
    const { nonce, hash } = mineWithPureJsMidstate(work);
    const subRes = await room.submit({ jobId: work.jobId, extranonce: work.extranonce, nonce });
    assert.equal(subRes.accepted, true, JSON.stringify(subRes));
    assert.equal(subRes.hash, hash);

    // Inspect the mined block directly via bitcoind getblock verbosity=2
    const block = await rpc.call('getblock', [subRes.hash, 2]);
    assert.ok(block.confirmations >= 1);
    assert.ok(block.tx.length >= 2);
    assert.ok(block.tx.some((t) => t.txid === txid), 'mempool tx included in mined block');

    const cbTx = block.tx[0];
    assert.equal(cbTx.vout.length, 6); // 5 participants (0% site fee) + 1 witness commitment

    for (let i = 0; i < 5; i++) {
      const vout = cbTx.vout[i];
      const sats = BigInt(Math.round(vout.value * 1e8));
      const expected = expectedShareSats + (BigInt(i) < expectedRemSats ? 1n : 0n);
      assert.equal(sats, expected);
      assert.equal(vout.scriptPubKey.hex, decodeAddress(participants[i], 'regtest').scriptPubKeyHex);
    }

    const commitVout = cbTx.vout[5];
    assert.equal(BigInt(Math.round(commitVout.value * 1e8)), 0n);
    assert.ok(commitVout.scriptPubKey.hex.startsWith('6a24aa21a9ed'));

    // Generate an external block and ensure pollTip refreshes the template while keeping locked participants
    const heightAfterSubmit = room.round.job.height;
    await rpc.call('generatetoaddress', [1, minerAddr]);
    await room.pollTip();
    assert.equal(room.round.job.height, heightAfterSubmit + 1);
    assert.equal(room.round.participants.length, 5);
  } finally {
    room?.stop();
    try { await rpc.call('stop'); } catch { /* ignore */ }
    await new Promise((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    await rm(datadir, { recursive: true, force: true });
  }
});

function connectStratumJsonClient(port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setEncoding('utf8');
    let buf = '';
    const waiters = [];
    const queue = [];

    function dispatch(msg) {
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    }

    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) dispatch(JSON.parse(line));
      }
    });
    sock.once('error', reject);
    sock.once('connect', () => {
      resolve({
        send(obj) {
          sock.write(JSON.stringify(obj) + '\n');
        },
        waitFor(pred, timeoutMs = 10_000) {
          const hit = queue.findIndex(pred);
          if (hit >= 0) return Promise.resolve(queue.splice(hit, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error('Stratum client timed out waiting for message')), timeoutMs);
            waiters.push({
              pred,
              resolve: (m) => { clearTimeout(t); res(m); },
            });
          });
        },
        close() {
          sock.destroy();
        },
      });
    });
  });
}

function stratumHeaderPrefixHex({ prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex, extranonce1Hex, extranonce2Hex, rolledVersion }) {
  const cbLegacy = Buffer.from(coinb1 + extranonce1Hex + extranonce2Hex + coinb2, 'hex');
  const cbTxidInternal = Buffer.from(sha256d(cbLegacy));
  const branchBufs = merkleBranch.map((h) => Buffer.from(h, 'hex'));
  const mRoot = rootFromBranch(cbTxidInternal, branchBufs);

  // Stratum prevhash is 8 words in reverse order, each word big-endian hex -> write LE to get internal byte order
  const prevWords = prevhash.match(/.{8}/g).map((w) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(Number.parseInt(w, 16) >>> 0, 0);
    return b;
  });
  const prevInternal = Buffer.concat(prevWords);

  const verBuf = Buffer.alloc(4);
  verBuf.writeUInt32LE(rolledVersion >>> 0, 0);
  const timeBuf = Buffer.alloc(4);
  timeBuf.writeUInt32LE(Number.parseInt(ntimeHex, 16) >>> 0, 0);
  const bitsBuf = Buffer.alloc(4);
  bitsBuf.writeUInt32LE(Number.parseInt(nbitsHex, 16) >>> 0, 0);

  return Buffer.concat([verBuf, prevInternal, mRoot, timeBuf, bitsBuf]).toString('hex');
}

test('full end-to-end Stratum v1 + AsicBoost (version-rolling) mining against real bitcoind -regtest', { skip: !BITCOIND_DIR && 'Set BITCOIND_DIR to run regtest integration' }, async () => {
  const datadir = await mkdtemp(join(tmpdir(), 'ln-stratum-regtest-'));
  const rpcPort = await getFreePort();
  const bitcoindBin = join(BITCOIND_DIR, 'bitcoind');
  const child = spawn(bitcoindBin, [
    '-regtest',
    `-datadir=${datadir}`,
    `-rpcport=${rpcPort}`,
    '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1',
    '-rpcuser=ln',
    '-rpcpassword=ln',
    '-fallbackfee=0.0002',
    '-server=1',
    '-listen=0',
    '-printtoconsole=0',
  ], { stdio: 'ignore' });

  const rpc = createRpcClient({
    url: `http://127.0.0.1:${rpcPort}`,
    user: 'ln',
    password: 'ln',
    timeoutMs: 10_000,
  });

  let room = null;
  let stratum = null;
  let client = null;
  try {
    for (let i = 0; i < 75; i++) {
      try {
        await rpc.getBlockchainInfo();
        break;
      } catch {
        if (i === 74) throw new Error('bitcoind did not become ready in time');
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    await rpc.call('createwallet', ['miner']);
    const minerAddr = await rpc.call('getnewaddress', ['', 'bech32']);
    await rpc.call('generatetoaddress', [101, minerAddr]);

    const participants = [
      await rpc.call('getnewaddress', ['p1', 'legacy']),
      await rpc.call('getnewaddress', ['p2', 'bech32']),
      await rpc.call('getnewaddress', ['p3', 'bech32m']),
    ];

    const mempoolTxid = await rpc.call('sendtoaddress', [participants[1], 1.25]);
    assert.ok(mempoolTxid);

    const stateFile = join(datadir, 'state.json');
    const config = loadConfig({
      BITCOIN_NETWORK: 'regtest',
      BITCOIN_RPC_URL: `http://127.0.0.1:${rpcPort}`,
      BITCOIN_RPC_USER: 'ln',
      BITCOIN_RPC_PASSWORD: 'ln',
      OPERATOR_ADDRESS: participants[0],
      ROOM_CAPACITY: '5',
      ROUND_SECONDS: '600',
      LOBBY_SECONDS: '30',
      MAX_JOINS_PER_IP_PER_ROUND: '10',
      STRATUM_ENABLED: 'true',
      STRATUM_HOST: '127.0.0.1',
      STRATUM_PORT: '0',
      STATE_FILE: stateFile,
    }, { dotenv: false });

    room = new RoomManager({ config, rpc, logger: quiet });
    await room.pollTip();

    await room.join(participants[0], '10.0.0.1');
    await room.join(participants[1], '10.0.0.2');

    stratum = createStratumServer({ config, room, logger: quiet });
    const bound = await stratum.start();
    assert.ok(bound?.port > 0);

    client = await connectStratumJsonClient(bound.port);
    client.send({
      id: 1,
      method: 'mining.configure',
      params: [['version-rolling'], { 'version-rolling.mask': '1fffe000', 'version-rolling.min-bit-count': 2 }],
    });
    const cfgRes = await client.waitFor((m) => m.id === 1);
    assert.equal(cfgRes.error, null);
    assert.equal(cfgRes.result['version-rolling'], true);

    client.send({ id: 2, method: 'mining.subscribe', params: ['regtest-asic/1.0'] });
    const subRes = await client.waitFor((m) => m.id === 2);
    assert.equal(subRes.error, null);
    const extranonce1Hex = subRes.result[1];
    assert.equal(extranonce1Hex.length, 8);

    client.send({ id: 3, method: 'mining.authorize', params: [`${participants[2]}.rig1`, 'x'] });
    const authRes = await client.waitFor((m) => m.id === 3);
    assert.equal(authRes.result, true, JSON.stringify(authRes));

    // Wait for room lock notification or trigger lockAndStart
    const foundBlockPromise = new Promise((resolve) => room.once('block', resolve));
    await room.lockAndStart();

    const notifyMsg = await client.waitFor(
      (m) => m.method === 'mining.notify' && m.params?.[0] === room.round.job.id,
    );
    const [jobId, prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex] = notifyMsg.params;

    const baseVersion = Number.parseInt(versionHex, 16) >>> 0;
    const versionBits = 0x00004000;
    const versionBitsHex = hex8(versionBits);
    const rolledVersion = ((baseVersion & ~0x1fffe000) | versionBits) >>> 0;
    const extranonce2Hex = '00000007';

    const headerPrefix = stratumHeaderPrefixHex({
      prevhash,
      coinb1,
      coinb2,
      merkleBranch,
      versionHex,
      nbitsHex,
      ntimeHex,
      extranonce1Hex,
      extranonce2Hex,
      rolledVersion,
    });
    const targetHex = targetToHex(bitsToTarget(nbitsHex));
    const { nonce, hash } = mineWithPureJsMidstate({
      headerPrefix,
      target: targetHex,
      nonceStart: 0,
      nonceCount: 1_000_000,
    });

    client.send({
      id: 4,
      method: 'mining.submit',
      params: [`${participants[2]}.rig1`, jobId, extranonce2Hex, ntimeHex, hex8(nonce), versionBitsHex],
    });
    const submitRes = await client.waitFor((m) => m.id === 4);
    assert.equal(submitRes.result, true, JSON.stringify(submitRes));

    const record = await foundBlockPromise;
    assert.equal(record.hash, hash);
    assert.equal(record.finder, participants[2]);

    const block = await rpc.call('getblock', [hash, 2]);
    assert.ok(block.confirmations >= 1);
    assert.notEqual(block.version & versionBits, 0, 'AsicBoost version-rolling bits preserved on-chain');
    assert.ok(block.tx.some((t) => t.txid === mempoolTxid), 'mempool tx included in Stratum-mined block');

    const jobBefore = room.blocksFound[0];
    const totalSats = BigInt(jobBefore.totalSats);
    const shareSats = totalSats / 3n;
    const remSats = totalSats % 3n;
    const cbTx = block.tx[0];
    assert.equal(cbTx.vout.length, 4); // 3 participants + 1 witness commitment
    for (let i = 0; i < 3; i++) {
      const vout = cbTx.vout[i];
      const sats = BigInt(Math.round(vout.value * 1e8));
      const expected = shareSats + (BigInt(i) < remSats ? 1n : 0n);
      assert.equal(sats, expected);
      assert.equal(vout.scriptPubKey.hex, decodeAddress(participants[i], 'regtest').scriptPubKeyHex);
    }
    const commitVout = cbTx.vout[3];
    assert.equal(BigInt(Math.round(commitVout.value * 1e8)), 0n);
    assert.ok(commitVout.scriptPubKey.hex.startsWith('6a24aa21a9ed'));

    const backupPath = join(datadir, 'winning-blocks', `${record.height}-${hash}.hex`);
    assert.equal(existsSyncFs(backupPath), true, `expected winning block backup at ${backupPath}`);
    assert.ok(readFileSyncFs(backupPath, 'utf8').trim().length >= 160);
  } finally {
    client?.close();
    stratum?.stop();
    room?.stop();
    try { await rpc.call('stop'); } catch { /* ignore */ }
    await new Promise((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
    await rm(datadir, { recursive: true, force: true });
  }
});

test('full end-to-end Solo Mine (HTTP REST + compiled C++ Stratum miner) against real bitcoind -regtest', { skip: !BITCOIND_DIR && 'Set BITCOIND_DIR to run regtest integration' }, async () => {
  const datadir = await mkdtemp(join(tmpdir(), 'ln-solo-regtest-'));
  const rpcPort = await getFreePort();
  const bitcoindBin = join(BITCOIND_DIR, 'bitcoind');
  const child = spawn(bitcoindBin, [
    '-regtest',
    `-datadir=${datadir}`,
    `-rpcport=${rpcPort}`,
    '-rpcbind=127.0.0.1',
    '-rpcallowip=127.0.0.1',
    '-rpcuser=ln',
    '-rpcpassword=ln',
    '-fallbackfee=0.0002',
    '-server=1',
    '-listen=0',
    '-printtoconsole=0',
  ], { stdio: 'ignore' });

  const rpc = createRpcClient({
    url: `http://127.0.0.1:${rpcPort}`,
    user: 'ln',
    password: 'ln',
    timeoutMs: 10_000,
  });

  let room = null;
  let httpServer = null;
  let stratum = null;
  let minerChild = null;
  try {
    for (let i = 0; i < 75; i++) {
      try {
        await rpc.getBlockchainInfo();
        break;
      } catch {
        if (i === 74) throw new Error('bitcoind did not become ready in time');
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    await rpc.call('createwallet', ['miner']);
    const minerAddr = await rpc.call('getnewaddress', ['', 'bech32']);
    await rpc.call('generatetoaddress', [101, minerAddr]);

    const soloAddr = await rpc.call('getnewaddress', ['solo', 'bech32m']);
    const peerAddr = await rpc.call('getnewaddress', ['peer', 'bech32']);
    const mempoolTxid1 = await rpc.call('sendtoaddress', [peerAddr, 0.75]);
    assert.ok(mempoolTxid1);

    const stateFile = join(datadir, 'state.json');
    const config = loadConfig({
      BITCOIN_NETWORK: 'regtest',
      BITCOIN_RPC_URL: `http://127.0.0.1:${rpcPort}`,
      BITCOIN_RPC_USER: 'ln',
      BITCOIN_RPC_PASSWORD: 'ln',
      HOST: '127.0.0.1',
      PORT: '0',
      ROOM_CAPACITY: '5',
      ROUND_SECONDS: '600',
      LOBBY_SECONDS: '30',
      MAX_JOINS_PER_IP_PER_ROUND: '10',
      STRATUM_ENABLED: 'true',
      STRATUM_HOST: '127.0.0.1',
      STRATUM_PORT: '0',
      STATE_FILE: stateFile,
    }, { dotenv: false });

    room = new RoomManager({ config, rpc, logger: quiet });
    await room.pollTip();

    httpServer = createServer({ config, room });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const httpPort = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${httpPort}`;

    stratum = createStratumServer({ config, room, logger: quiet });
    const stratumBound = await stratum.start();
    assert.ok(stratumBound?.port > 0);

    // Phase A: Browser True Solo Mine via HTTP REST (/api/solo -> /api/work -> /api/submit)
    const soloRes = await fetch(`${baseUrl}/api/solo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: soloAddr }),
    });
    assert.equal(soloRes.status, 200);
    const soloBody = await soloRes.json();
    assert.equal(soloBody.status, 'solo');
    assert.ok(soloBody.roomId);

    const workRes = await fetch(`${baseUrl}/api/work?roomId=${encodeURIComponent(soloBody.roomId)}`);
    assert.equal(workRes.status, 200);
    const work = await workRes.json();
    assert.equal(work.outputCount, 2);

    const { nonce, hash } = mineWithPureJsMidstate(work);
    const subRes = await fetch(`${baseUrl}/api/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: work.jobId,
        extranonce: work.extranonce,
        nonce,
        roomId: soloBody.roomId,
        address: soloAddr,
      }),
    });
    assert.equal(subRes.status, 200);
    const subBody = await subRes.json();
    assert.equal(subBody.accepted, true, JSON.stringify(subBody));
    assert.equal(subBody.hash, hash);

    const block1 = await rpc.call('getblock', [hash, 2]);
    assert.ok(block1.confirmations >= 1);
    assert.ok(block1.tx.some((t) => t.txid === mempoolTxid1), 'mempool tx1 included in REST solo block');
    const cb1 = block1.tx[0];
    assert.equal(cb1.vout.length, 2); // 100% solo payout + BIP141 witness commitment
    assert.equal(
      BigInt(Math.round(cb1.vout[0].value * 1e8)),
      BigInt(room.blocksFound[0].totalSats),
    );
    assert.equal(cb1.vout[0].scriptPubKey.hex, decodeAddress(soloAddr, 'regtest').scriptPubKeyHex);
    assert.equal(BigInt(Math.round(cb1.vout[1].value * 1e8)), 0n);
    assert.ok(cb1.vout[1].scriptPubKey.hex.startsWith('6a24aa21a9ed'));

    const backup1 = join(datadir, 'winning-blocks', `${block1.height}-${hash}.hex`);
    assert.equal(existsSyncFs(backup1), true, `expected winning block backup at ${backup1}`);

    const stopRes = await fetch(`${baseUrl}/api/solo/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: soloBody.roomId, address: soloAddr }),
    });
    assert.equal(stopRes.status, 200);

    // Phase B: Compiled C++ miner/luckynonce-miner binary (<address>.solo) over real TCP Stratum
    const minerBin = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'miner', 'luckynonce-miner');
    assert.equal(existsSyncFs(minerBin), true, `expected compiled C++ miner at ${minerBin}`);

    // Advance tip so bitcoind builds a fresh getblocktemplate including mempoolTxid2
    await rpc.call('generatetoaddress', [1, minerAddr]);
    const mempoolTxid2 = await rpc.call('sendtoaddress', [peerAddr, 0.5]);
    assert.ok(mempoolTxid2);
    await room.pollTip();
    assert.ok(room.template.transactions.some((t) => t.txid === mempoolTxid2), 'template includes mempoolTxid2');

    const foundBlockPromise = new Promise((resolveFound, rejectFound) => {
      const timer = setTimeout(() => rejectFound(new Error('C++ Stratum miner did not find regtest block within 15s')), 15_000);
      room.once('block', (rec) => {
        clearTimeout(timer);
        resolveFound(rec);
      });
    });

    minerChild = spawn(minerBin, [
      '--host', '127.0.0.1',
      '--port', String(stratumBound.port),
      '--address', soloAddr,
      '--worker', 'solo',
      '--threads', '1',
      '--no-pin',
      '--diff', '0.0001',
    ], { stdio: 'ignore' });

    const rec2 = await foundBlockPromise;
    try { minerChild.kill('SIGINT'); } catch { /* ignore */ }
    await new Promise((resExit) => {
      const tk = setTimeout(() => { try { minerChild.kill('SIGKILL'); } catch {} resExit(); }, 3000);
      minerChild.once('exit', () => { clearTimeout(tk); resExit(); });
    });

    assert.equal(rec2.solo, true);
    assert.equal(rec2.finder, soloAddr);

    const block2 = await rpc.call('getblock', [rec2.hash, 2]);
    assert.ok(block2.confirmations >= 1);
    assert.ok(block2.tx.some((t) => t.txid === mempoolTxid2), 'mempool tx2 included in C++ Stratum solo block');
    const cb2 = block2.tx[0];
    assert.equal(cb2.vout.length, 2);
    assert.equal(BigInt(Math.round(cb2.vout[0].value * 1e8)), BigInt(rec2.totalSats));
    assert.equal(cb2.vout[0].scriptPubKey.hex, decodeAddress(soloAddr, 'regtest').scriptPubKeyHex);
    assert.equal(BigInt(Math.round(cb2.vout[1].value * 1e8)), 0n);
    assert.ok(cb2.vout[1].scriptPubKey.hex.startsWith('6a24aa21a9ed'));

    const backup2 = join(datadir, 'winning-blocks', `${rec2.height}-${rec2.hash}.hex`);
    assert.equal(existsSyncFs(backup2), true, `expected winning block backup at ${backup2}`);
    assert.ok(readFileSyncFs(backup2, 'utf8').trim().length >= 160);
  } finally {
    if (minerChild && minerChild.exitCode === null) {
      try { minerChild.kill('SIGKILL'); } catch { /* ignore */ }
    }
    stratum?.stop();
    httpServer?.close();
    room?.stop();
    try { await rpc.call('stop'); } catch { /* ignore */ }
    await new Promise((resolveExit) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolveExit(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolveExit(); });
    });
    await rm(datadir, { recursive: true, force: true });
  }
});
