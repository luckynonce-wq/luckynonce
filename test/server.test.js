import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from '../src/server.js';
import { RoomManager } from '../src/roomManager.js';
import { createMockRpc } from '../src/mockRpc.js';
import { loadConfig } from '../src/config.js';
import { sha256d } from '../shared/sha256.js';

const quiet = { info() {}, warn() {}, error() {} };

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58check(payload) {
  const full = Buffer.concat([payload, Buffer.from(sha256d(payload)).subarray(0, 4)]);
  let n = BigInt('0x' + full.toString('hex'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of full) { if (b === 0) s = '1' + s; else break; }
  return s;
}
const regtestAddr = (i) => b58check(Buffer.from([0x6f, ...Buffer.alloc(20, i + 10)]));

async function startTestServer(env = {}) {
  let clock = 1_700_000_000_000;
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    OPERATOR_ADDRESS: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
    ROOM_CAPACITY: '5',
    ROUND_SECONDS: '600',
    LOBBY_SECONDS: '60',
    MAX_JOINS_PER_IP_PER_ROUND: '10',
    ...env,
  }, { dotenv: false });
  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, now: () => clock, logger: quiet });
  await room.pollTip();
  const server = createServer({ config, room });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    room,
    rpc,
    advance: (ms) => { clock += ms; },
    close: async () => {
      room.stop();
      await new Promise((r) => server.close(r));
    },
  };
}

test('static files, shared modules, security headers, and traversal block', async () => {
  const srv = await startTestServer();
  try {
    for (const [path, expectedType] of [
      ['/', 'text/html'],
      ['/LICENSE', 'text/plain'],
      ['/manifest.webmanifest', 'application/manifest+json'],
      ['/sw.js', 'text/javascript'],
      ['/icons/icon-180.png', 'image/png'],
      ['/icons/icon-192.png', 'image/png'],
      ['/icons/icon-512.png', 'image/png'],
      ['/icons/icon-maskable-192.png', 'image/png'],
      ['/icons/icon-maskable-512.png', 'image/png'],
      ['/js/app.js', 'text/javascript'],
      ['/shared/address.js', 'text/javascript'],
      ['/css/style.css', 'text/css'],
    ]) {
      const res = await fetch(srv.baseUrl + path);
      assert.equal(res.status, 200, path);
      assert.ok(res.headers.get('content-type').includes(expectedType), path);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      if (path === '/LICENSE') {
        const lic = await res.text();
        assert.ok(lic.includes('MIT License'));
      } else if (path === '/manifest.webmanifest') {
        const manifest = await res.json();
        assert.equal(manifest.display, 'standalone');
        assert.equal(manifest.short_name, 'LUCKY_NONCE');
        assert.ok(manifest.icons.some((i) => i.purpose === 'any' && i.sizes === '512x512'));
        assert.ok(manifest.icons.some((i) => i.purpose === 'maskable' && i.sizes === '512x512'));
      } else if (path.endsWith('.png')) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
      }
    }

    const traversal = await fetch(`${srv.baseUrl}/../package.json`);
    assert.equal(traversal.status, 404);

    for (const auditPath of [
      '/source/bitcoin/coinbase.js',
      '/source/bitcoin/split.js',
      '/source/bitcoin/merkle.js',
      '/source/bitcoin/job.js',
      '/source/bitcoin/block.js',
      '/source/rpc.js',
      '/source/stratum.js',
    ]) {
      const res = await fetch(srv.baseUrl + auditPath);
      assert.equal(res.status, 200, auditPath);
      assert.ok(res.headers.get('content-type').includes('text/plain'), auditPath);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const src = await res.text();
      assert.ok(src.includes('SPDX-License-Identifier: MIT'), auditPath);
    }

    for (const blockedPath of [
      '/source/config.js',
      '/source/roomManager.js',
      '/source/../package.json',
      '/source/../.env',
    ]) {
      const res = await fetch(srv.baseUrl + blockedPath);
      assert.equal(res.status, 404, blockedPath);
    }
  } finally {
    await srv.close();
  }
});

test('REST lifecycle: health, state, join validation, work 204->200, submit, progress', async () => {
  const srv = await startTestServer();
  try {
    const health = await (await fetch(`${srv.baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.chain, 'regtest');

    const badJoin = await fetch(`${srv.baseUrl}/api/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: 'invalid-addr' }),
    });
    assert.equal(badJoin.status, 400);

    const joinRes = await fetch(`${srv.baseUrl}/api/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: regtestAddr(1) }),
    });
    assert.equal(joinRes.status, 200);
    const joinBody = await joinRes.json();
    assert.equal(joinBody.status, 'joined');
    assert.equal(joinBody.position, 1);

    // Still in lobby -> /api/work returns 204
    const workLobby = await fetch(`${srv.baseUrl}/api/work`);
    assert.equal(workLobby.status, 204);

    // Advance past lobby -> mining starts
    srv.advance(60_000);
    await srv.room.tick();

    const state = await (await fetch(`${srv.baseUrl}/api/state`)).json();
    assert.equal(state.round.phase, 'mining');
    assert.equal(state.round.split.shares, 1);

    const workRes = await fetch(`${srv.baseUrl}/api/work?roomId=${encodeURIComponent(state.round.id)}`);
    assert.equal(workRes.status, 200);
    const work = await workRes.json();
    assert.equal(work.jobId, state.round.jobId);
    assert.equal(work.roomId, state.round.id);

    // Find a valid nonce locally using the job's check helper
    let nonce = work.nonceStart;
    while (!srv.room.round.job.check(work.extranonce, nonce).valid) nonce++;

    const progRes = await fetch(`${srv.baseUrl}/api/progress`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: 5000, best: { jobId: work.jobId, extranonce: work.extranonce, nonce } }),
    });
    assert.equal(progRes.status, 200);
    assert.equal((await progRes.json()).ok, true);

    const submitRes = await fetch(`${srv.baseUrl}/api/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: work.jobId, extranonce: work.extranonce, nonce }),
    });
    assert.equal(submitRes.status, 200);
    const submitBody = await submitRes.json();
    assert.equal(submitBody.accepted, true);
    assert.notEqual(srv.room.round.job.id, work.jobId);
  } finally {
    await srv.close();
  }
});

test('SSE /api/events sends initial state and broadcasts block events', async () => {
  const srv = await startTestServer();
  const ac = new AbortController();
  try {
    const res = await fetch(`${srv.baseUrl}/api/events`, { signal: ac.signal });
    assert.equal(res.status, 200);
    assert.ok(res.headers.get('content-type').includes('text/event-stream'));

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const events = [];

    const readUntil = async (predicate) => {
      while (!predicate(events)) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const evMatch = frame.match(/^event:\s*(.+)$/m);
          const dataMatch = frame.match(/^data:\s*(.+)$/m);
          if (evMatch && dataMatch) {
            events.push({ event: evMatch[1], data: JSON.parse(dataMatch[1]) });
          }
        }
      }
    };

    await readUntil((ev) => ev.some((e) => e.event === 'state'));
    assert.equal(events[0].event, 'state');

    await srv.room.join(regtestAddr(2), '1.2.3.4');
    srv.advance(60_000);
    await srv.room.tick();

    const w = srv.room.getWork();
    let nonce = w.nonceStart;
    while (!srv.room.round.job.check(w.extranonce, nonce).valid) nonce++;
    const sub = await srv.room.submit({ jobId: w.jobId, extranonce: w.extranonce, nonce });
    assert.equal(sub.accepted, true);

    await readUntil((ev) => ev.some((e) => e.event === 'block'));
    const blockEvent = events.find((e) => e.event === 'block');
    assert.equal(blockEvent.data.hash, sub.hash);
    assert.equal(blockEvent.data.participants, 1);
  } finally {
    ac.abort();
    await srv.close();
  }
});

test('GET /api/transactions returns coinbase payout outputs and block transactions', async () => {
  const srv = await startTestServer();
  try {
    const minerAddr = regtestAddr(5);
    await srv.room.join(minerAddr, '1.2.3.4');
    srv.advance(60_000);
    await srv.room.tick();

    const res = await fetch(`${srv.baseUrl}/api/transactions?offset=0&limit=10`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.roomNumber, 1);
    assert.ok(data.totalCount >= 1);
    assert.equal(data.txs[0].isCoinbase, true);
    assert.ok(data.txs[0].txid);
    assert.equal(data.txs[0].outputs.length, 1);
    assert.equal(data.txs[0].outputs[0].address, minerAddr);
  } finally {
    await srv.close();
  }
});

test('REST solo lifecycle: POST /api/solo, GET /api/work?roomId, GET /api/transactions?roomId, POST /api/solo/stop', async () => {
  const srv = await startTestServer();
  try {
    const soloAddr = regtestAddr(6);
    const startRes = await fetch(`${srv.baseUrl}/api/solo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: soloAddr }),
    });
    assert.equal(startRes.status, 200);
    const started = await startRes.json();
    assert.equal(started.status, 'solo');
    assert.ok(started.roomId);

    const workRes = await fetch(`${srv.baseUrl}/api/work?roomId=${encodeURIComponent(started.roomId)}`);
    assert.equal(workRes.status, 200);
    const work = await workRes.json();
    assert.equal(work.roomId, started.roomId);
    assert.equal(work.outputCount, 2); // 1 solo payout + 1 witness commitment

    const txRes = await fetch(`${srv.baseUrl}/api/transactions?roomId=${encodeURIComponent(started.roomId)}&offset=0&limit=10`);
    assert.equal(txRes.status, 200);
    const txData = await txRes.json();
    assert.equal(txData.solo, true);
    assert.equal(txData.txs[0].outputs.length, 1);
    assert.equal(txData.txs[0].outputs[0].address, soloAddr);

    const stopRes = await fetch(`${srv.baseUrl}/api/solo/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: started.roomId, address: soloAddr }),
    });
    assert.equal(stopRes.status, 200);
    const stopped = await stopRes.json();
    assert.equal(stopped.stopped, true);
    assert.equal(srv.room.publicState().soloRooms.length, 0);
  } finally {
    await srv.close();
  }
});
