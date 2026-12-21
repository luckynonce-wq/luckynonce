import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoomManager, JoinError } from '../src/roomManager.js';
import { createMockRpc } from '../src/mockRpc.js';
import { loadConfig } from '../src/config.js';
import { headerHash } from '../src/bitcoin/header.js';
import { hexToInternal } from '../src/bitcoin/bytes.js';
import { merkleRoot } from '../src/bitcoin/merkle.js';

const quiet = { info() {}, warn() {}, error() {} };

// Valid regtest addresses (bech32 P2WPKH with distinct programs) generated via the BIP173 test key + variants
const ADDRS = [
  'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080',
];

function setup(env = {}) {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest', BITCOIN_RPC_MOCK: 'true',
    OPERATOR_ADDRESS: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
    ROOM_CAPACITY: '5', ROUND_SECONDS: '600', LOBBY_SECONDS: '30', MAX_JOINS_PER_IP_PER_ROUND: '25',
    ...env,
  }, { dotenv: false });
  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  return { room, rpc, config, advance: (ms) => { clock += ms; } };
}

/** Make N distinct valid regtest P2PKH-style addresses by base58check-encoding hashes. */
import { sha256d } from '../shared/sha256.js';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58check(payload) {
  const full = Buffer.concat([payload, Buffer.from(sha256d(payload)).subarray(0, 4)]);
  let n = BigInt('0x' + full.toString('hex'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of full) { if (b === 0) s = '1' + s; else break; }
  return s;
}
const addr = (i) => b58check(Buffer.from([0x6f, ...Buffer.alloc(20, i + 1)]));

async function mineValid(room) {
  for (;;) {
    const w = room.getWork();
    for (let k = 0; k < 64; k++) {
      const nonce = w.nonceStart + k;
      const { valid } = room.round.job.check(w.extranonce, nonce);
      if (valid) return { w, nonce };
    }
  }
}

test('continuous nextRoundAt countdown rolls forward when no waiting rooms exist', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  const initialNext = room.nextRoundAt;
  advance(30_000);
  await room.tick();
  assert.equal(room.activeRooms.length, 0);
  assert.equal(room.nextRoundAt, initialNext + 30_000);
});

test('first join opens a lobby; lobby locks into a mining round after LOBBY_SECONDS', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  const r1 = await room.join(addr(0), 'ip1');
  assert.equal(r1.status, 'joined');
  assert.equal(r1.roomNumber, 1);
  assert.equal(room.round.phase, 'lobby');
  assert.equal((await room.join(addr(0), 'ip1')).status, 'already');
  await room.join(addr(1), 'ip2');
  advance(30_000);
  await room.tick();
  assert.equal(room.round.phase, 'mining');
  assert.equal(room.round.job.outputs.length, 2); // 2 users, 0% site fee
  assert.equal(room.round.job.split.shares, 2);
});

test('auto-assigns overflow participants into Room #2 and locks all rooms concurrently at 00:00', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  for (let i = 0; i < 5; i++) {
    const r = await room.join(addr(i), `ip${i}`);
    assert.equal(r.roomNumber, 1);
  }
  const r6 = await room.join(addr(5), 'ip5');
  assert.equal(r6.status, 'joined');
  assert.equal(r6.roomNumber, 2);
  assert.equal(r6.position, 1);
  assert.equal(room.waitingRooms.length, 2);

  advance(30_000);
  await room.tick();
  assert.equal(room.activeRooms.length, 2);
  assert.equal(room.waitingRooms.length, 0);
  assert.equal(room.activeRooms[0].participants.length, 5);
  assert.equal(room.activeRooms[0].job.split.shares, 5);
  assert.equal(room.activeRooms[1].participants.length, 1);
  assert.equal(room.activeRooms[1].job.split.shares, 1);
  assert.notEqual(
    room.activeRooms[0].job.coinbaseFor(0).merkleRoot.toString('hex'),
    room.activeRooms[1].job.coinbaseFor(0).merkleRoot.toString('hex'),
  );
  assert.equal(room.getWork(room.activeRooms[1].id).roomNumber, 2);
});

test('waiting rooms during an active round become the next locked round when timer expires', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a');
  advance(30_000); await room.tick();
  const w1 = await room.join(addr(1), 'b');
  const w2 = await room.join(addr(2), 'c');
  assert.equal(w1.status, 'joined');
  assert.equal(w1.inCurrentRound, false);
  assert.equal(w2.roomNumber, 1);
  const firstId = room.round.id;
  advance(600_000); await room.tick();
  assert.notEqual(room.round.id, firstId);
  assert.equal(room.round.phase, 'mining');
  assert.deepEqual(room.round.participants.map((p) => p.address), [addr(1), addr(2)]);
  assert.equal(room.queue.length, 0);
  assert.equal(room.history[0].id, firstId);
});

test('endRound transitions atomically without empty activeRooms while template fetch awaits', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a');
  advance(30_000); await room.tick();
  await room.join(addr(0), 'a'); // auto-queued for next round

  let observedEmptyMidAwait = false;
  const origGetBlockTemplate = rpc.getBlockTemplate.bind(rpc);
  rpc.getBlockTemplate = async () => {
    await new Promise((r) => setTimeout(r, 15));
    if (room.activeRooms.length === 0) observedEmptyMidAwait = true;
    return origGetBlockTemplate();
  };

  advance(600_000);
  await room.tick();
  assert.equal(observedEmptyMidAwait, false);
  assert.equal(room.roundCounter, 2);
  assert.equal(room.activeRooms.length, 1);
  assert.deepEqual(room.activeRooms[0].participants.map((p) => p.address), [addr(0)]);
});

test('new network block refreshes templates across all active rooms', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  for (let i = 0; i < 6; i++) await room.join(addr(i), `ip${i}`);
  advance(30_000); await room.tick();
  const j1 = room.activeRooms[0].job.id;
  const j2 = room.activeRooms[1].job.id;
  rpc.advance();
  await room.pollTip();
  assert.notEqual(room.activeRooms[0].job.id, j1);
  assert.notEqual(room.activeRooms[1].job.id, j2);
  assert.equal(room.activeRooms[0].participants.length, 5);
  assert.equal(room.activeRooms[1].participants.length, 1);
});

test('round with empty queue returns to idle', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a');
  advance(30_000); await room.tick();
  advance(600_000); await room.tick();
  assert.equal(room.round, null);
});

test('invalid and wrong-network addresses are rejected', async () => {
  const { room } = setup();
  await room.pollTip();
  await assert.rejects(room.join('not-an-address'), JoinError);
  await assert.rejects(room.join('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'), /regtest/);
});

test('per-IP join limit', async () => {
  const { room } = setup({ MAX_JOINS_PER_IP_PER_ROUND: '2' });
  await room.pollTip();
  await room.join(addr(0), 'same');
  await room.join(addr(1), 'same');
  await assert.rejects(room.join(addr(2), 'same'), /Too many/);
});

test('work units never overlap and cover distinct extranonces', async () => {
  const { room, advance, config } = setup({ WORK_UNIT_LOG2: '30' });
  await room.pollTip();
  await room.join(addr(0), 'a'); advance(30_000); await room.tick();
  const seen = new Set();
  for (let i = 0; i < 12; i++) {
    const w = room.getWork();
    const key = `${w.extranonce}:${w.nonceStart}`;
    assert.ok(!seen.has(key));
    seen.add(key);
    assert.equal(w.nonceCount, config.workUnitSize);
    assert.equal(w.extranonce, Math.floor(i / 4)); // 2^32 / 2^30 = 4 units per extranonce
  }
});

test('header prefix + nonce from a work unit hashes to what the server verifies', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a'); advance(30_000); await room.tick();
  const w = room.getWork();
  const nonce = w.nonceStart + 7;
  const nb = Buffer.alloc(4); nb.writeUInt32LE(nonce);
  const header = Buffer.concat([Buffer.from(w.headerPrefix, 'hex'), nb]);
  assert.equal(headerHash(header), room.round.job.check(w.extranonce, nonce).hash);
});

test('valid nonce is submitted via submitblock; template refreshes; participants stay locked', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a'); await room.join(addr(1), 'b');
  advance(30_000); await room.tick();
  const jobBefore = room.round.job;
  const heightBefore = jobBefore.height;
  const { w, nonce } = await mineValid(room);

  const res = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
  assert.equal(res.accepted, true, JSON.stringify(res));
  assert.equal(rpc.accepted.length, 1);

  // Submitted block: header + 1 tx (coinbase). Check its merkle root = coinbase txid.
  const blockHex = rpc.accepted[0].hex;
  const block = Buffer.from(blockHex, 'hex');
  assert.equal(block[80], 1, 'tx count');
  const cb = jobBefore.coinbaseFor(w.extranonce);
  assert.ok(block.subarray(81).equals(cb.full), 'coinbase bytes in block');
  assert.ok(block.subarray(36, 68).equals(merkleRoot([cb.txidInternal])));

  // template refreshed to the next height with the same locked participant set
  assert.notEqual(room.round.job.id, jobBefore.id);
  assert.equal(room.round.job.height, heightBefore + 1);
  assert.equal(room.round.participants.length, 2);
  assert.equal(room.blocksFound.length, 1);

  // the old job id is now stale
  const stale = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
  assert.equal(stale.reason, 'stale-job');
});

test('high-hash submissions are rejected without calling submitblock', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a'); advance(30_000); await room.tick();
  const w = room.getWork();
  let nonce = w.nonceStart;
  while (room.round.job.check(w.extranonce, nonce).valid) nonce++;
  const res = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
  assert.equal(res.reason, 'high-hash');
  assert.equal(rpc.accepted.length, 0);
});

test('a new network block refreshes the template mid-round', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a'); advance(30_000); await room.tick();
  const before = room.round.job;
  rpc.advance();
  await room.pollTip();
  assert.notEqual(room.round.job.id, before.id);
  assert.equal(room.round.job.height, before.height + 1);
  assert.equal(room.round.phase, 'mining');
});

test('progress reports feed the hash counter and verified best hash', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a'); advance(30_000); await room.tick();
  const w = room.getWork();
  const r = room.reportProgress({ hashes: 1_000_000, best: { jobId: w.jobId, extranonce: w.extranonce, nonce: 5 } });
  assert.ok(r.ok);
  assert.equal(room.round.hashes, 1_000_000);
  assert.ok(room.round.best.zeros >= 0);
  assert.ok(room.hashrate() > 0);
  const s = room.publicState();
  assert.equal(s.round.count, 1);
  assert.equal(s.round.split.shares, 1);
  assert.ok(s.activeRooms[0].hashrate > 0);
  JSON.stringify(s); // must be serializable (no BigInt)
});

test('live per-client room hashrate sums active miners, reacts to core/duty changes, and expires stale clients', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), '1.1.1.1');
  await room.join(addr(1), '2.2.2.2');
  advance(30_000);
  await room.tick();

  room.reportProgress({ hashes: 1000, clientId: 'c1', address: addr(0), rate: 500_000 });
  room.reportProgress({ hashes: 2000, clientId: 'c2', address: addr(1), rate: 1_500_000_000_000 }); // 1.5 TH/s ASIC
  assert.equal(room.roomHashrate(room.activeRooms[0]), 1_500_000_500_000);
  assert.equal(room.hashrate(), 1_500_000_500_000);

  let serialized = room.publicState().activeRooms[0];
  assert.equal(serialized.participants[0].hashrate, 500_000);
  assert.equal(serialized.participants[0].isAsic, false);
  assert.equal(serialized.participants[1].hashrate, 1_500_000_000_000);
  assert.equal(serialized.participants[1].isAsic, true);

  // Explicit asic flag also marks participant as ASIC even below rate threshold
  room.reportProgress({ hashes: 100, clientId: 'c1', address: addr(0), rate: 12_000_000, asic: true });
  serialized = room.publicState().activeRooms[0];
  assert.equal(serialized.participants[0].hashrate, 12_000_000);
  assert.equal(serialized.participants[0].isAsic, true);
  assert.equal(room.roomHashrate(room.activeRooms[0]), 1_500_012_000_000);

  // User 2 stops mining (rate = 0, no asic) -> drops cleanly without waiting 30s
  room.reportProgress({ hashes: 0, clientId: 'c2', address: addr(1), rate: 0, asic: false });
  assert.equal(room.roomHashrate(room.activeRooms[0]), 12_000_000);

  // Inactive client expires after TTL (12s)
  advance(13_000);
  assert.equal(room.roomHashrate(room.activeRooms[0]), 0);
});

test('siteStats tracks total mining rooms/users and leaderboard keeps verified top-10 closest hashes', async () => {
  const { room, rpc, advance } = setup({ ROOM_CAPACITY: '5' });
  await room.pollTip();
  for (let i = 0; i < 6; i++) await room.join(addr(i), `ip${i}`);
  advance(30_000);
  await room.tick();

  let s = room.publicState();
  assert.equal(s.siteStats.miningRooms, 2);
  assert.equal(s.siteStats.miningUsers, 6);

  // Submit 12 distinct candidates across both rooms; duplicate & spoofed address should be handled cleanly
  const r1 = room.activeRooms[0];
  const r2 = room.activeRooms[1];
  const job1 = r1.job;
  const w1 = room.getWork(r1.id);
  for (let nonce = 0; nonce < 12; nonce++) {
    room.reportProgress({
      hashes: 100,
      best: { jobId: job1.id, extranonce: w1.extranonce, nonce },
      roomId: r1.id,
      clientId: `c-${nonce % 5}`,
      rate: 250_000 + nonce * 100_000,
      address: nonce === 0 ? 'spoofed-addr' : addr(nonce % 5),
    });
  }
  // Re-submitting same candidate should deduplicate
  room.reportProgress({
    hashes: 50,
    best: { jobId: job1.id, extranonce: w1.extranonce, nonce: 1 },
    roomId: r1.id,
    address: addr(1),
  });

  // Report Room #2 ASIC miner -> appears #1 in topHashrates site-wide
  room.reportProgress({
    hashes: 5000,
    roomId: r2.id,
    clientId: 'r2-asic',
    rate: 2_500_000_000_000,
    address: addr(5),
    asic: true,
  });

  // Report two separate tabs for addr(1) in Room #1 (1.4 MH/s + 1.6 MH/s, alongside earlier c-1 at 1.35 MH/s):
  // Room #1 combined group rate sums all active clients, while topHashrates reflects only the peak individual rate (1.6 MH/s)!
  room.reportProgress({
    hashes: 40,
    roomId: r1.id,
    clientId: 'c-1-tabA',
    rate: 1_400_000,
    address: addr(1),
  });
  room.reportProgress({
    hashes: 60,
    roomId: r1.id,
    clientId: 'c-1-tabB',
    rate: 1_600_000,
    address: addr(1),
  });

  // Refresh template (job1 becomes prevJob) and ensure a late candidate for job1 still verifies!
  rpc.advance();
  await room.pollTip();
  assert.notEqual(r1.job.id, job1.id);
  room.reportProgress({
    hashes: 25,
    best: { jobId: job1.id, extranonce: w1.extranonce, nonce: 15 },
    roomId: r1.id,
    clientId: 'c-2',
    rate: 850_000,
    address: addr(2),
  });

  s = room.publicState();
  assert.equal(s.leaderboard.length, 10);
  for (let i = 1; i < s.leaderboard.length; i++) {
    assert.ok(s.leaderboard[i - 1].hash <= s.leaderboard[i].hash, 'leaderboard must be sorted ascending by hash');
  }
  assert.ok(s.leaderboard.every((e) => e.hashrate > 0), 'closest hashes record achieving hashrate');
  assert.ok(!s.leaderboard.some((e) => e.address === 'spoofed-addr'), 'spoofed address rejected');
  assert.ok(s.leaderboard.some((e) => e.address === addr(1) || e.address === addr(2)), 'valid room participant recorded');

  assert.ok(s.topHashrates.length >= 2 && s.topHashrates.length <= 10);
  assert.equal(s.topHashrates[0].address, addr(5));
  assert.equal(s.topHashrates[0].hashrate, 2_500_000_000_000);
  assert.equal(s.topHashrates[0].isAsic, true);
  assert.equal(s.topHashrates[0].roomNumber, 2);
  // Individual leaderboard for addr(1) must report peak individual client rate (1.6M), not merged 4.35M or Room #1 group total
  const indiv1 = s.topHashrates.find((e) => e.address === addr(1));
  assert.equal(indiv1.hashrate, 1_600_000);
  assert.equal(indiv1.roomNumber, 1);
  for (let i = 1; i < s.topHashrates.length; i++) {
    assert.ok(s.topHashrates[i - 1].hashrate >= s.topHashrates[i].hashrate, 'topHashrates sorted descending');
  }

  // Group leaderboard ranks Room #2 (2.5 TH/s, 1/5 miners, hasAsic=true) above Room #1 (combined sum > individual peak)
  assert.equal(s.topRoomHashrates.length, 2);
  assert.equal(s.topRoomHashrates[0].roomNumber, 2);
  assert.equal(s.topRoomHashrates[0].hashrate, 2_500_000_000_000);
  assert.equal(s.topRoomHashrates[0].hasAsic, true);
  assert.equal(s.topRoomHashrates[0].participants, 1);
  assert.equal(s.topRoomHashrates[1].roomNumber, 1);
  assert.ok(s.topRoomHashrates[1].hashrate >= 1_850_000, 'Room #1 group rate sums all clients in Room #1');
  assert.equal(s.topRoomHashrates[1].participants, 5);

  // Expire clients after TTL -> both rate leaderboards empty
  advance(13_000);
  const expiredState = room.publicState();
  assert.equal(expiredState.topHashrates.length, 0);
  assert.equal(expiredState.topRoomHashrates.length, 0);
});

test('aggregates multiple browser and Stratum miners attached to the same payout address', async () => {
  const { room, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'ip0');
  advance(30_000);
  await room.tick();

  room.reportProgress({
    hashes: 5000,
    roomId: room.round.id,
    clientId: 'browser-tab-1',
    rate: 180_000,
    address: addr(0),
  });
  room.recordExternalShare({
    room: room.round,
    job: room.round.job,
    hash: '0000000000000000000000000000000000000000000000000000000000000001',
    clientId: 'stratum-rig-1',
    address: addr(0),
    rate: 150_000_000,
    hashesDelta: 1_000_000,
    asic: false,
  });
  room.recordExternalShare({
    room: room.round,
    job: room.round.job,
    hash: '0000000000000000000000000000000000000000000000000000000000000002',
    clientId: 'stratum-rig-2',
    address: addr(0),
    rate: 250_000_000,
    hashesDelta: 2_000_000,
    asic: false,
  });

  const s = room.publicState();
  assert.equal(s.activeRooms[0].participants.length, 1);
  const p = s.activeRooms[0].participants[0];
  assert.equal(p.address, addr(0));
  assert.equal(p.browserCount, 1);
  assert.equal(p.stratumCount, 2);
  assert.equal(p.browserRate, 180_000);
  assert.equal(p.stratumRate, 400_000_000);
  assert.equal(p.hashrate, 400_180_000);
});

test('persists Top-10 closest hashes and blocksFound atomically to JSON file across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'luckynonce-state-'));
  const stateFile = join(dir, 'nested', 'state-regtest.json');
  try {
    const { room, rpc, advance } = setup({ STATE_FILE: stateFile });
    await room.pollTip();
    await room.join(addr(0), 'ip0');
    await room.join(addr(1), 'ip1');
    advance(30_000);
    await room.tick();

    const w = room.getWork();
    const jobId = room.round.job.id;

    // Submit several candidates -> triggers leaderboard persistence
    for (let nonce = 1; nonce <= 12; nonce++) {
      room.reportProgress({
        hashes: 100,
        best: { jobId, extranonce: w.extranonce, nonce },
        roomId: room.round.id,
        clientId: 'p0',
        rate: 420_000 + nonce,
        address: addr(0),
      });
    }

    // Mine and submit a winning block -> triggers blocksFound persistence
    const { w: wWin, nonce: winNonce } = await mineValid(room);
    const sub = await room.submit({
      jobId: wWin.jobId,
      extranonce: wWin.extranonce,
      nonce: winNonce,
      roomId: wWin.roomId,
      address: addr(1),
      rate: 999_000,
    });
    assert.equal(sub.accepted, true);
    assert.equal(existsSync(stateFile), true);

    const savedBefore = room.publicState();
    assert.equal(savedBefore.leaderboard.length, 10);
    assert.equal(savedBefore.blocksFound.length, 1);
    assert.equal(savedBefore.blocksFound[0].finder, addr(1));
    assert.equal(savedBefore.blocksFoundTotal, 1);
    assert.equal(savedBefore.siteStats.blocksFound, 1);
    assert.equal(savedBefore.blocksEarnedSats, savedBefore.blocksFound[0].totalSats);
    assert.equal(savedBefore.siteStats.blocksEarnedSats, savedBefore.blocksFound[0].totalSats);

    // Brand-new RoomManager pointing at the same STATE_FILE restores everything
    const cfg2 = loadConfig({
      BITCOIN_NETWORK: 'regtest',
      BITCOIN_RPC_MOCK: 'true',
      STATE_FILE: stateFile,
    }, { dotenv: false });
    const restored = new RoomManager({ config: cfg2, rpc, logger: quiet });
    const restoredState = restored.publicState();
    assert.deepEqual(restoredState.leaderboard, savedBefore.leaderboard);
    assert.deepEqual(restoredState.blocksFound, savedBefore.blocksFound);
    assert.equal(restoredState.blocksFound[0].finder, addr(1));
    assert.equal(restoredState.blocksFoundTotal, 1);
    assert.equal(restoredState.blocksEarnedSats, savedBefore.blocksEarnedSats);

    // Higher all-time counters (beyond recent history array) are preserved
    const rawTotals = JSON.parse(readFileSync(stateFile, 'utf8'));
    rawTotals.blocksFoundTotal = 25;
    rawTotals.blocksEarnedSats = (BigInt(savedBefore.blocksEarnedSats) + 50_000_000_000n).toString();
    const totalsFile = join(dir, 'totals.json');
    writeFileSync(totalsFile, JSON.stringify(rawTotals), 'utf8');
    const cfgTotals = loadConfig({ BITCOIN_NETWORK: 'regtest', BITCOIN_RPC_MOCK: 'true', STATE_FILE: totalsFile }, { dotenv: false });
    const fromTotals = new RoomManager({ config: cfgTotals, rpc, logger: quiet });
    assert.equal(fromTotals.publicState().blocksFoundTotal, 25);
    assert.equal(fromTotals.publicState().blocksEarnedSats, rawTotals.blocksEarnedSats);

    // Corrupt JSON fails gracefully without throwing
    const badFile = join(dir, 'corrupt.json');
    writeFileSync(badFile, '{not valid json', 'utf8');
    const cfgBad = loadConfig({ BITCOIN_NETWORK: 'regtest', BITCOIN_RPC_MOCK: 'true', STATE_FILE: badFile }, { dotenv: false });
    const fromBad = new RoomManager({ config: cfgBad, rpc, logger: quiet });
    assert.equal(fromBad.leaderboard.length, 0);
    assert.equal(fromBad.blocksFound.length, 0);

    // Network mismatch ignores entries cleanly
    const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
    raw.network = 'mainnet';
    const mismatchFile = join(dir, 'mismatch.json');
    writeFileSync(mismatchFile, JSON.stringify(raw), 'utf8');
    const cfgMismatch = loadConfig({ BITCOIN_NETWORK: 'regtest', BITCOIN_RPC_MOCK: 'true', STATE_FILE: mismatchFile }, { dotenv: false });
    const fromMismatch = new RoomManager({ config: cfgMismatch, rpc, logger: quiet });
    assert.equal(fromMismatch.leaderboard.length, 0);
    assert.equal(fromMismatch.blocksFound.length, 0);

    // STATE_FILE=none stays memory-only and writes nothing to disk
    const cfgNone = loadConfig({ BITCOIN_NETWORK: 'regtest', STATE_FILE: 'none' }, { dotenv: false });
    assert.equal(cfgNone.stateFile, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser submission succeeds for recent cached job across periodic-refresh and round rollover when prevHash matches tip', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();
  await room.join(addr(0), 'a');
  await room.join(addr(1), 'b');
  advance(30_000);
  await room.tick();

  const w1 = room.getWork();
  const job1 = room.round.job;
  const nonce = findNonce(job1, w1.extranonce, w1.nonceStart);

  // Advance job via periodic mempool refresh (tip unchanged, new jobId)
  await room.refreshTemplate('periodic-refresh');
  assert.notEqual(room.round.job.id, w1.jobId);
  assert.equal(room.round.job.prevHash, job1.prevHash);

  const res = await room.submit({ jobId: w1.jobId, extranonce: w1.extranonce, nonce });
  assert.equal(res.accepted, true, JSON.stringify(res));
  assert.equal(rpc.accepted.length, 1);

  // Start another round, grab work w2, roll round over via timer (activeRooms = []),
  // then submit winning nonce for w2 while prevHash still equals room.tip.
  const w2 = room.getWork();
  const job2 = room.round.job;
  const nonce2 = findNonce(job2, w2.extranonce, w2.nonceStart);
  advance(600_000);
  await room.tick();
  assert.equal(room.activeRooms.length, 0);

  const resAfterRollover = await room.submit({ jobId: w2.jobId, extranonce: w2.extranonce, nonce: nonce2 });
  assert.equal(resAfterRollover.accepted, true, JSON.stringify(resAfterRollover));
  assert.equal(rpc.accepted.length, 2);
});

test('submit retries transient submitblock RPC errors and backs up winning block hex to disk before RPC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ln-backup-'));
  const stateFile = join(dir, 'state.json');
  try {
    let clock = 1_700_000_000_000;
    const config = loadConfig({
      BITCOIN_NETWORK: 'regtest',
      BITCOIN_RPC_MOCK: 'true',
      OPERATOR_ADDRESS: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
      ROOM_CAPACITY: '5',
      ROUND_SECONDS: '600',
      LOBBY_SECONDS: '30',
      STATE_FILE: stateFile,
    }, { dotenv: false });

    const rpc = createMockRpc();
    const origSubmit = rpc.submitBlock;
    let calls = 0;
    rpc.submitBlock = async (hex) => {
      calls += 1;
      if (calls <= 2) throw new Error(`transient timeout #${calls}`);
      return origSubmit(hex);
    };

    const room = new RoomManager({
      config,
      rpc,
      now: () => clock,
      logger: quiet,
      submitRetryDelaysMs: [1, 1, 1],
    });
    await room.pollTip();
    await room.join(addr(0), 'a');
    clock += 30_000;
    await room.tick();

    const w = room.getWork();
    const job = room.round.job;
    const nonce = findNonce(job, w.extranonce, w.nonceStart);
    const { hash, blockHex } = job.check(w.extranonce, nonce);

    const res = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
    assert.equal(res.accepted, true, JSON.stringify(res));
    assert.equal(calls, 3);
    assert.equal(rpc.accepted.length, 1);

    const backupFile = join(dir, 'winning-blocks', `${job.height}-${hash}.hex`);
    assert.equal(existsSync(backupFile), true, `expected winning block backup at ${backupFile}`);
    assert.equal(readFileSync(backupFile, 'utf8').trim(), blockHex);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function findNonce(job, extranonce, start = 0) {
  let n = start >>> 0;
  while (!job.check(extranonce, n).valid) n++;
  return n;
}

test('true solo mode starts immediately, pays 100%, feeds topHashrates with solo flag, stops & expires cleanly', async () => {
  const { room, rpc, advance } = setup();
  await room.pollTip();

  const soloAddr = addr(0);
  const res = await room.startSolo(soloAddr, '1.2.3.4');
  assert.equal(res.status, 'solo');
  assert.ok(res.roomId.startsWith('solo-'));

  const sr = room.findSoloRoomForAddress(soloAddr);
  assert.ok(sr);
  assert.equal(sr.solo, true);
  assert.equal(sr.participants.length, 1);
  assert.equal(room.activeRooms.length, 0);

  room.reportProgress({
    hashes: 5000,
    roomId: res.roomId,
    clientId: 'tab-solo-1',
    rate: 420_000,
    address: soloAddr,
  });

  const st = room.publicState();
  assert.equal(st.soloRooms.length, 1);
  assert.equal(st.siteStats.soloMiners, 1);
  assert.equal(st.siteStats.miningUsers, 1);
  assert.equal(st.topRoomHashrates.length, 0);
  assert.equal(st.topHashrates.length, 1);
  assert.equal(st.topHashrates[0].solo, true);
  assert.equal(st.topHashrates[0].roomNumber, null);
  assert.equal(st.topHashrates[0].hashrate, 420_000);

  const w = room.getWork(res.roomId);
  assert.equal(w.roomId, res.roomId);
  assert.equal(w.outputCount, 2); // 1 solo payout + 1 witness commitment
  const nonce = findNonce(sr.job, w.extranonce, w.nonceStart);
  const sub = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce, roomId: res.roomId, address: soloAddr });
  assert.equal(sub.accepted, true, JSON.stringify(sub));
  assert.equal(rpc.accepted.length, 1);
  assert.equal(room.blocksFound[0].solo, true);
  assert.equal(room.blocksFound[0].payouts.length, 1);
  assert.equal(room.blocksFound[0].payouts[0].address, soloAddr);

  // Stop & idle expiry
  const stopRes = room.stopSolo({ roomId: res.roomId, address: soloAddr, clientId: 'tab-solo-1' });
  assert.equal(stopRes.stopped, true);
  assert.equal(room.publicState().soloRooms.length, 0);

  const r2 = await room.startSolo(addr(1), '1.2.3.5');
  const sr2 = room.findSoloRoomForAddress(addr(1));
  const jobIdBefore = sr2.job.id;
  const heightBefore = sr2.job.height;
  // Keep solo session active past templateRefreshSeconds and call periodic-refresh: job must NOT change
  advance(65_000);
  room.reportProgress({ hashes: 1000, roomId: r2.roomId, clientId: 'tab-solo-2', rate: 100_000, address: addr(1) });
  await room.tick();
  await room.refreshTemplate('periodic-refresh');
  assert.equal(sr2.job.id, jobIdBefore);
  assert.equal(sr2.job.height, heightBefore);

  // Only when the Bitcoin network tip actually moves does the solo job update
  rpc.advance();
  await room.pollTip();
  assert.notEqual(sr2.job.id, jobIdBefore);
  assert.equal(sr2.job.height, heightBefore + 1);

  assert.equal(room.publicState().soloRooms.length, 1);
  advance(95_000);
  await room.tick();
  assert.equal(room.publicState().soloRooms.length, 0);
  void r2;
});

test('tipUpdatedAt initializes from block header time, updates on tip move and found block', async () => {
  const { room, rpc, advance } = setup();
  // Seed initial tip timestamp 120s before our deterministic clock (1_700_000_000_000)
  rpc.getBlockHeader = async () => ({ time: 1_699_999_880 });
  await room.pollTip();
  assert.equal(room.publicState().network.tipUpdatedAt, 1_699_999_880_000);

  // Advance clock & change tip -> tipUpdatedAt updates to current now()
  advance(45_000); // now = 1_700_000_045_000
  rpc.advance();
  await room.pollTip();
  assert.equal(room.publicState().network.tipUpdatedAt, 1_700_000_045_000);

  // Future-dated initial header timestamp clamps to now()
  const setupFuture = setup();
  setupFuture.rpc.getBlockHeader = async () => ({ time: 1_800_000_000 });
  await setupFuture.room.pollTip();
  assert.equal(setupFuture.room.publicState().network.tipUpdatedAt, 1_700_000_000_000);

  // Winning block submission updates tipUpdatedAt to now()
  const soloAddr = addr(2);
  const res = await room.startSolo(soloAddr, '1.2.3.6');
  const sr = room.findSoloRoomForAddress(soloAddr);
  const w = room.getWork(res.roomId);
  let winNonce = w.nonceStart;
  for (let k = 0; k < 512; k++) {
    if (sr.job.check(w.extranonce, w.nonceStart + k).valid) {
      winNonce = w.nonceStart + k;
      break;
    }
  }
  advance(30_000); // now = 1_700_000_075_000
  const sub = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce: winNonce, roomId: res.roomId, address: soloAddr });
  assert.equal(sub.accepted, true);
  assert.equal(room.publicState().network.tipUpdatedAt, 1_700_000_075_000);
});

test('shared room only fetches new mempool templates on tip update or found block (no 60s refresh or same-tip rollover refetch)', async () => {
  const { room, rpc, config, advance } = setup();
  assert.equal(config.templateRefreshSeconds, 0);

  let gbtCalls = 0;
  const origGbt = rpc.getBlockTemplate.bind(rpc);
  rpc.getBlockTemplate = async () => {
    gbtCalls += 1;
    return origGbt();
  };

  await room.pollTip();
  assert.equal(gbtCalls, 1);

  await room.join(addr(0), 'a');
  await room.join(addr(1), 'b');
  advance(30_000);
  await room.tick(); // lock Round 1 on existing tip template
  assert.equal(gbtCalls, 1);
  const jobId1 = room.activeRooms[0].job.id;

  // Advancing past 60s and 180s must NOT refetch template or replace job
  advance(65_000);
  await room.tick();
  advance(180_000);
  await room.tick();
  assert.equal(gbtCalls, 1);
  assert.equal(room.activeRooms[0].job.id, jobId1);

  // Rolling over into Round 2 on the same tip must reuse existing template
  await room.join(addr(0), 'a');
  advance(600_000);
  await room.tick();
  assert.equal(room.roundCounter, 2);
  assert.equal(gbtCalls, 1);
  const jobId2 = room.activeRooms[0].job.id;

  // Advancing the Bitcoin network tip MUST fetch a new template and rebuild the job
  rpc.advance();
  await room.pollTip();
  assert.equal(gbtCalls, 2);
  assert.notEqual(room.activeRooms[0].job.id, jobId2);
  const jobId3 = room.activeRooms[0].job.id;

  // Finding a block MUST fetch a new template and rebuild the job
  const w = room.getWork();
  const nonce = findNonce(room.activeRooms[0].job, w.extranonce, w.nonceStart);
  const res = await room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
  assert.equal(res.accepted, true);
  assert.equal(gbtCalls, 3);
  assert.notEqual(room.activeRooms[0].job.id, jobId3);
});

void ADDRS;
