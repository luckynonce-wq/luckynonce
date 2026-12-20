import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { loadConfig } from '../src/config.js';
import { createMockRpc } from '../src/mockRpc.js';
import { RoomManager } from '../src/roomManager.js';
import { createStratumServer, computeWindowHashrate, diffToTarget } from '../src/stratum.js';
import { buildCoinbase, coinbaseParts, computeWitnessCommitment } from '../src/bitcoin/coinbase.js';
import { prevHashForStratum, VERSION_ROLLING_MASK } from '../src/bitcoin/job.js';
import { serializeHeader, headerHash, bitsToTarget, meetsTarget } from '../src/bitcoin/header.js';
import { hexToInternal, sha256d } from '../src/bitcoin/bytes.js';
import { decodeAddress } from '../shared/address.js';

const quiet = { info() {}, warn() {}, error() {} };

function stratumClient(port) {
  const socket = net.createConnection({ host: '127.0.0.1', port });
  socket.setEncoding('utf8');
  let buf = '';
  const pending = new Map();
  const notifications = [];
  const waiters = [];

  socket.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== null && msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg);
      } else {
        notifications.push(msg);
        while (waiters.length) {
          const w = waiters.shift();
          w();
        }
      }
    }
  });

  let seq = 0;
  return {
    call(method, params = []) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        socket.write(JSON.stringify({ id, method, params }) + '\n');
      });
    },
    async waitNotify(predicate, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const idx = notifications.findIndex(predicate);
        if (idx >= 0) return notifications.splice(idx, 1)[0];
        if (Date.now() > deadline) throw new Error('Timed out waiting for Stratum notification');
        await new Promise((r) => {
          const t = setTimeout(r, 50);
          waiters.push(() => { clearTimeout(t); r(); });
        });
      }
    },
    close() {
      socket.destroy();
    },
  };
}

test('computeWindowHashrate gives unbiased fixed-window estimates without endpoint spikes', () => {
  const startedAt = 1_700_000_000_000;
  const windowMs = 180_000;
  const targetRate = 500_000_000;
  // ~36 shares over 180s matching 500 MH/s: diff per 5s share = (500e6 * 5) / 2^32
  const diffPerShare = (targetRate * 5) / (2 ** 32);
  const steadyWindow = Array.from({ length: 36 }, (_, i) => ({
    t: startedAt + (i + 1) * 5000,
    diff: diffPerShare,
  }));
  const steadyEst = computeWindowHashrate({
    shareWindow: steadyWindow,
    startedAt,
    now: startedAt + 180_000,
    windowMs,
  });
  assert.ok(Math.abs(steadyEst - targetRate) / targetRate < 0.02, `expected ~500 MH/s, got ${steadyEst}`);

  // Two shares landing 1s apart after 20s of mining must use the full 20s span (not / 1s!)
  const clusterEst = computeWindowHashrate({
    shareWindow: [
      { t: startedAt + 19_000, diff: 1 },
      { t: startedAt + 20_000, diff: 1 },
    ],
    startedAt,
    now: startedAt + 20_000,
    windowMs,
  });
  const expectedCluster = (2 * (2 ** 32)) / 20;
  assert.ok(Math.abs(clusterEst - expectedCluster) < 1, `expected unbiased ~429 MH/s, got ${clusterEst}`);
});

test('coinbaseParts reassembles legacy coinbase byte-for-byte with any 8-byte extranonce', () => {
  const addr = decodeAddress('bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'regtest');
  const outputs = [{ address: addr.address, scriptPubKey: addr.scriptPubKey, value: 5_000_000_000n, role: 'miner' }];
  const wtxCommit = computeWitnessCommitment([]);
  const { coinbase1, coinbase2 } = coinbaseParts({ height: 105, outputs, witnessCommitmentHex: wtxCommit, tag: '/LuckyNonce/' });
  const extranonce1 = Buffer.from('80000001', 'hex');
  const extranonce2 = Buffer.from('0000002a', 'hex');
  const extranonce = Buffer.concat([extranonce1, extranonce2]);
  const fullCb = buildCoinbase({ height: 105, extranonce, outputs, witnessCommitmentHex: wtxCommit, tag: '/LuckyNonce/' });

  const assembled = Buffer.concat([coinbase1, extranonce1, extranonce2, coinbase2]);
  assert.equal(assembled.toString('hex'), fullCb.legacy.toString('hex'));
});

test('prevHashForStratum reverses 4-byte words to match header bytes 4..35', () => {
  const display = '00000000000000000003ba27aa200b1cecaad478d2b00432346c3f1f3986da1a';
  const s = prevHashForStratum(display);
  const wordsReversedInside = Buffer.concat(
    s.match(/.{8}/g).map((w) => Buffer.from(w, 'hex').reverse()),
  );
  assert.equal(wordsReversedInside.toString('hex'), hexToInternal(display).toString('hex'));
});

test('Stratum v1 server handles subscribe, configure (AsicBoost), authorize, share submit, and submitblock', async () => {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '30',
    MAX_JOINS_PER_IP_PER_ROUND: '10',
    STRATUM_ENABLED: 'true',
    STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: '0',
    STRATUM_START_DIFF: '1',
    STATE_FILE: 'none',
  }, { dotenv: false });

  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const stratum = createStratumServer({ config, room, logger: quiet });
  room.setStratumProvider(() => stratum.status());
  const bound = await stratum.start();
  const client = stratumClient(bound.port);

  try {
    // 1. AsicBoost configure + subscribe
    const cfgRes = await client.call('mining.configure', [['version-rolling'], { 'version-rolling.mask': '1fffe000' }]);
    assert.equal(cfgRes.error, null);
    assert.equal(cfgRes.result['version-rolling'], true);
    assert.equal(cfgRes.result['version-rolling.mask'], VERSION_ROLLING_MASK.toString(16).padStart(8, '0'));

    const subRes = await client.call('mining.subscribe', ['bitaxe-ultra/2.4']);
    assert.equal(subRes.error, null);
    const extranonce1 = subRes.result[1];
    assert.equal(extranonce1.length, 8);
    assert.equal(subRes.result[2], 4);

    // 2. Reject invalid payout address, then accept valid regtest address
    const badAuth = await client.call('mining.authorize', ['not-a-valid-btc-address', 'x']);
    assert.equal(badAuth.result, false);
    assert.equal(badAuth.error[0], 20);

    const minerAddr = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
    const okAuth = await client.call('mining.authorize', [`${minerAddr}.bitaxe1`, 'x']);
    assert.equal(okAuth.result, true);

    // Advance lobby to lock Room #1
    clock += 30_000;
    await room.tick();
    assert.equal(room.activeRooms.length, 1);
    assert.equal(room.activeRooms[0].participants[0].address, minerAddr);

    // Wait for locked room notify
    const jobIdLocked = room.activeRooms[0].job.id;
    const notify = await client.waitNotify((m) => m.method === 'mining.notify' && m.params[0] === jobIdLocked);
    const [jobId, prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex] = notify.params;

    // 3. Reconstruct header locally using rolled AsicBoost version bits + extranonce2
    const extranonce2 = '00000005';
    const cbRaw = Buffer.from(coinb1 + extranonce1 + extranonce2 + coinb2, 'hex');
    let merkle = sha256d(cbRaw);
    for (const branchHex of merkleBranch) {
      merkle = sha256d(Buffer.concat([merkle, Buffer.from(branchHex, 'hex')]));
    }
    const rolledBitsNum = 0x00002000;
    const rolledBitsHex = rolledBitsNum.toString(16).padStart(8, '0');
    const effVersion = ((Number.parseInt(versionHex, 16) >>> 0) & ~VERSION_ROLLING_MASK) | rolledBitsNum;
    const prevInternal = Buffer.concat(prevhash.match(/.{8}/g).map((w) => Buffer.from(w, 'hex').reverse()));
    const prevDisplayHex = Buffer.from(prevInternal).reverse().toString('hex');
    const target = bitsToTarget(nbitsHex);
    const ntime = Number.parseInt(ntimeHex, 16) >>> 0;

    let winNonceHex = null;
    for (let nonce = 0; nonce < 500; nonce++) {
      const h = serializeHeader({ version: effVersion | 0, prevHash: prevDisplayHex, merkleRoot: merkle, time: ntime, bits: nbitsHex, nonce });
      if (meetsTarget(headerHash(h), target)) {
        winNonceHex = nonce.toString(16).padStart(8, '0');
        break;
      }
    }
    assert.ok(winNonceHex, 'Found winning nonce within 500 iterations on regtest target');

    // 4. Submit winning share -> accepted, room marked as ASIC, block submitted & persisted
    const submitRes = await client.call('mining.submit', [`${minerAddr}.bitaxe1`, jobId, extranonce2, ntimeHex, winNonceHex, rolledBitsHex]);
    assert.equal(submitRes.result, true);
    assert.equal(submitRes.error, null);

    // Duplicate share must be rejected cleanly (code 22)
    const dupRes = await client.call('mining.submit', [`${minerAddr}.bitaxe1`, jobId, extranonce2, ntimeHex, winNonceHex, rolledBitsHex]);
    assert.equal(dupRes.result, false);
    assert.equal(dupRes.error[0], 22);

    const state = room.publicState();
    assert.equal(state.blocksFoundTotal, 1);
    assert.equal(state.blocksFound[0].finder, minerAddr);
    assert.equal(state.activeRooms[0].participants[0].isAsic, true);
    assert.ok(state.activeRooms[0].participants[0].hashrate > 0);
    assert.equal(state.stratum.enabled, true);
    assert.equal(state.stratum.connectedMiners, 1);
  } finally {
    client.close();
    stratum.stop();
    room.stop();
  }
});

test('non-ASIC Stratum miner stays classified as stratum (not browser or ASIC on 1 lucky share)', async () => {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '30',
    STRATUM_ENABLED: 'true',
    STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: '0',
    STRATUM_START_DIFF: '1',
    STATE_FILE: 'none',
  }, { dotenv: false });

  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const stratum = createStratumServer({ config, room, logger: quiet });
  room.setStratumProvider(() => stratum.status());
  const bound = await stratum.start();
  const client = stratumClient(bound.port);

  try {
    const subRes = await client.call('mining.subscribe', ['luckynonce-cpp/1.0']);
    const extranonce1 = subRes.result[1];
    const minerAddr = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
    await client.call('mining.authorize', [`${minerAddr}.cpp1`, 'x']);
    clock += 30_000;
    await room.tick();

    const jobIdLocked = room.activeRooms[0].job.id;
    const notify = await client.waitNotify((m) => m.method === 'mining.notify' && m.params[0] === jobIdLocked);
    const [jobId, prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex] = notify.params;

    const cbRaw = Buffer.from(coinb1 + extranonce1 + '00000001' + coinb2, 'hex');
    const spHex = prevhash.match(/.{8}/g).map((w) => Buffer.from(w, 'hex').reverse());
    const prevDisplayHex = Buffer.from(Buffer.concat(spHex)).reverse().toString('hex');
    let merkle = sha256d(cbRaw);
    for (const branchHex of merkleBranch) merkle = sha256d(Buffer.concat([merkle, Buffer.from(branchHex, 'hex')]));
    const target = bitsToTarget(nbitsHex);
    const version = Number.parseInt(versionHex, 16) | 0;
    const ntime = Number.parseInt(ntimeHex, 16) >>> 0;

    let winNonceHex = null;
    for (let nonce = 0; nonce < 500; nonce++) {
      const h = serializeHeader({ version, prevHash: prevDisplayHex, merkleRoot: merkle, time: ntime, bits: nbitsHex, nonce });
      if (meetsTarget(headerHash(h), target)) {
        winNonceHex = nonce.toString(16).padStart(8, '0');
        break;
      }
    }
    assert.ok(winNonceHex);

    // 1 single share immediately after connecting (> 1 GH/s spike at 1s span) should NOT latch isAsic=true
    const res = await client.call('mining.submit', [`${minerAddr}.cpp1`, jobId, '00000001', ntimeHex, winNonceHex]);
    assert.equal(res.result, true);

    const p = room.publicState().activeRooms[0].participants[0];
    assert.equal(p.stratumCount, 1);
    assert.equal(p.browserCount, 0);
    assert.equal(p.isAsic, false);
    assert.ok(p.stratumRate > 0);
  } finally {
    client.close();
    stratum.stop();
    room.stop();
  }
});

test('Stratum session shows stratumCount=1 immediately upon active room lock and clears on disconnect', async () => {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '30',
    STRATUM_ENABLED: 'true',
    STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: '0',
    STRATUM_START_DIFF: '1',
    STATE_FILE: 'none',
  }, { dotenv: false });

  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const stratum = createStratumServer({ config, room, logger: quiet });
  room.setStratumProvider(() => stratum.status());
  const bound = await stratum.start();
  const client = stratumClient(bound.port);

  try {
    await client.call('mining.subscribe', ['luckynonce-cpp/1.0']);
    const minerAddr = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
    await client.call('mining.authorize', [`${minerAddr}.cpp1`, 'x']);
    clock += 30_000;
    await room.tick();

    const jobIdLocked = room.activeRooms[0].job.id;
    await client.waitNotify((m) => m.method === 'mining.notify' && m.params[0] === jobIdLocked);

    const beforeShare = room.publicState().activeRooms[0].participants[0];
    assert.equal(beforeShare.stratumCount, 1);
    assert.equal(beforeShare.browserCount, 0);
    assert.equal(beforeShare.isAsic, false);

    client.close();
    await new Promise((r) => setTimeout(r, 60));
    const afterDisconnect = room.publicState().activeRooms[0].participants[0];
    assert.equal(afterDisconnect.stratumCount, 0);
    assert.equal(afterDisconnect.browserCount, 0);
  } finally {
    client.close();
    stratum.stop();
    room.stop();
  }
});

test('Stratum worker tagged <address>.solo enters true solo mode and mines 100% reward blocks immediately', async () => {
  const clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '30',
    STRATUM_ENABLED: 'true',
    STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: '0',
    STRATUM_START_DIFF: '1',
    STATE_FILE: 'none',
  }, { dotenv: false });

  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const stratum = createStratumServer({ config, room, logger: quiet });
  room.setStratumProvider(() => stratum.status());
  const bound = await stratum.start();
  const client = stratumClient(bound.port);

  try {
    const subRes = await client.call('mining.subscribe', ['luckynonce-cpp/1.0']);
    const extranonce1 = subRes.result[1];
    const minerAddr = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
    const authRes = await client.call('mining.authorize', [`${minerAddr}.solo`, 'x']);
    assert.equal(authRes.result, true);

    assert.equal(room.waitingRooms.length, 0);
    assert.equal(room.activeRooms.length, 0);
    assert.equal(room.publicState().soloRooms.length, 1);

    const soloJobId = room.findSoloRoomForAddress(minerAddr).job.id;
    const notify = await client.waitNotify((m) => m.method === 'mining.notify' && m.params[0] === soloJobId);
    const [jobId, prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex] = notify.params;

    const cbRaw = Buffer.from(coinb1 + extranonce1 + '00000001' + coinb2, 'hex');
    const spHex = prevhash.match(/.{8}/g).map((w) => Buffer.from(w, 'hex').reverse());
    const prevDisplayHex = Buffer.from(Buffer.concat(spHex)).reverse().toString('hex');
    let merkle = sha256d(cbRaw);
    for (const branchHex of merkleBranch) merkle = sha256d(Buffer.concat([merkle, Buffer.from(branchHex, 'hex')]));
    const target = bitsToTarget(nbitsHex);
    const version = Number.parseInt(versionHex, 16) | 0;
    const ntime = Number.parseInt(ntimeHex, 16) >>> 0;

    let winNonceHex = null;
    for (let nonce = 0; nonce < 500; nonce++) {
      const h = serializeHeader({ version, prevHash: prevDisplayHex, merkleRoot: merkle, time: ntime, bits: nbitsHex, nonce });
      if (meetsTarget(headerHash(h), target)) {
        winNonceHex = nonce.toString(16).padStart(8, '0');
        break;
      }
    }
    assert.ok(winNonceHex);

    const sub = await client.call('mining.submit', [`${minerAddr}.solo`, jobId, '00000001', ntimeHex, winNonceHex]);
    assert.equal(sub.result, true);
    assert.equal(rpc.accepted.length, 1);
    assert.equal(room.blocksFound[0].solo, true);
    assert.equal(room.blocksFound[0].finder, minerAddr);
    assert.equal(room.blocksFound[0].payouts.length, 1);
  } finally {
    client.close();
    stratum.stop();
    room.stop();
  }
});

test('mining.suggest_difficulty updates already-pushed job target so shares are not falsely rejected', async () => {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '30',
    STRATUM_ENABLED: 'true',
    STRATUM_HOST: '127.0.0.1',
    STRATUM_PORT: '0',
    STRATUM_START_DIFF: '1',
    STATE_FILE: 'none',
  }, { dotenv: false });

  const rpc = createMockRpc({ bits: '1d00ffff' });
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const stratum = createStratumServer({ config, room, logger: quiet });
  room.setStratumProvider(() => stratum.status());
  const bound = await stratum.start();
  const client = stratumClient(bound.port);

  try {
    const subRes = await client.call('mining.subscribe', ['luckynonce-cpp/1.0']);
    const extranonce1 = subRes.result[1];
    const minerAddr = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
    const authRes = await client.call('mining.authorize', [`${minerAddr}.cpp1`, 'x']);
    assert.equal(authRes.result, true);

    const notify = await client.waitNotify((m) => m.method === 'mining.notify');
    const [jobId, prevhash, coinb1, coinb2, merkleBranch, versionHex, nbitsHex, ntimeHex] = notify.params;

    const lowerDiff = 1e-7;
    const suggestRes = await client.call('mining.suggest_difficulty', [lowerDiff]);
    assert.equal(suggestRes.result, true);
    await client.waitNotify((m) => m.method === 'mining.set_difficulty' && m.params[0] === lowerDiff);

    const cbRaw = Buffer.from(coinb1 + extranonce1 + '00000001' + coinb2, 'hex');
    const spHex = prevhash.match(/.{8}/g).map((w) => Buffer.from(w, 'hex').reverse());
    const prevDisplayHex = Buffer.from(Buffer.concat(spHex)).reverse().toString('hex');
    let merkle = sha256d(cbRaw);
    for (const branchHex of merkleBranch) merkle = sha256d(Buffer.concat([merkle, Buffer.from(branchHex, 'hex')]));
    const lowTarget = diffToTarget(lowerDiff);
    const startTarget = diffToTarget(1);
    const version = Number.parseInt(versionHex, 16) | 0;
    const ntime = Number.parseInt(ntimeHex, 16) >>> 0;

    let shareNonceHex = null;
    for (let nonce = 0; nonce < 50_000; nonce++) {
      const h = serializeHeader({ version, prevHash: prevDisplayHex, merkleRoot: merkle, time: ntime, bits: nbitsHex, nonce });
      const digest = headerHash(h);
      if (meetsTarget(digest, lowTarget) && !meetsTarget(digest, startTarget)) {
        shareNonceHex = nonce.toString(16).padStart(8, '0');
        break;
      }
    }
    assert.ok(shareNonceHex, 'Found nonce meeting lowered diff 1e-7 but not diff 1');

    const submitRes = await client.call('mining.submit', [`${minerAddr}.cpp1`, jobId, '00000001', ntimeHex, shareNonceHex]);
    assert.equal(submitRes.result, true);
    assert.equal(submitRes.error, null);
  } finally {
    client.close();
    stratum.stop();
    room.stop();
  }
});
