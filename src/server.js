/**
 * HTTP server: REST API + Server-Sent Events + static frontend.
 * Zero runtime dependencies (node:http only).
 *
 *   GET  /api/state      full public room state
 *   GET  /api/events     SSE stream: `state` (1 Hz + on change), `job`, `block`
 *   POST /api/join       { address }                         -> joined | queued
 *   GET  /api/work       next work unit for the current job  (204 when not mining)
 *   POST /api/submit     { jobId, extranonce, nonce }        -> submitblock if it meets target
 *   POST /api/progress   { hashes, best? }                   -> room hash counter
 *   GET  /api/health
 */
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createRpcClient } from './rpc.js';
import { createMockRpc } from './mockRpc.js';
import { RoomManager, JoinError } from './roomManager.js';
import { createPriceFeed } from './priceFeed.js';
import { createStratumServer } from './stratum.js';
import { createXBot } from './xBot.js';
import { createTelegramBot } from './telegramBot.js';
import { createBlueskyBot } from './blueskyBot.js';
import { createNostrBot } from './nostrBot.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATIC_DIRS = { '/shared/': join(ROOT, 'shared'), '/': join(ROOT, 'public') };
const AUDIT_SOURCE_FILES = new Map([
  ['/source/bitcoin/coinbase.js', join(ROOT, 'src', 'bitcoin', 'coinbase.js')],
  ['/source/bitcoin/split.js', join(ROOT, 'src', 'bitcoin', 'split.js')],
  ['/source/bitcoin/merkle.js', join(ROOT, 'src', 'bitcoin', 'merkle.js')],
  ['/source/bitcoin/job.js', join(ROOT, 'src', 'bitcoin', 'job.js')],
  ['/source/bitcoin/block.js', join(ROOT, 'src', 'bitcoin', 'block.js')],
  ['/source/rpc.js', join(ROOT, 'src', 'rpc.js')],
  ['/source/stratum.js', join(ROOT, 'src', 'stratum.js')],
]);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data: https://peerpush.com; style-src 'self'; script-src 'self'; worker-src 'self'",
};

/** Token-bucket rate limiter keyed by ip+bucket with continuous per-minute refill. */
function createRateLimiter() {
  const buckets = new Map();
  setInterval(() => {
    const cutoff = Date.now() - 120_000;
    for (const [k, b] of buckets) {
      if (b.at < cutoff) buckets.delete(k);
    }
  }, 60_000).unref();
  return (key, limitPerMinute) => {
    const now = Date.now();
    const b = buckets.get(key) || { tokens: limitPerMinute, at: now };
    const elapsed = Math.max(0, now - b.at);
    b.tokens = Math.min(limitPerMinute, b.tokens + (elapsed / 60_000) * limitPerMinute);
    b.at = now;
    if (b.tokens < 1) {
      buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    buckets.set(key, b);
    return true;
  };
}

function sendJson(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extraHeaders });
  res.end(data);
}

async function readJson(req, limit = 4096) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

async function serveStatic(req, res, pathname) {
  for (const [prefix, dir] of Object.entries(STATIC_DIRS)) {
    if (!pathname.startsWith(prefix)) continue;
    let rel = pathname.slice(prefix.length) || 'index.html';
    const file = normalize(join(dir, rel));
    if (!file.startsWith(dir)) break; // path traversal
    try {
      const s = await stat(file);
      if (!s.isFile()) continue;
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      res.end(body);
      return true;
    } catch { /* try next */ }
  }
  return false;
}

export function createServer({ config, room, priceFeed = null }) {
  const allow = createRateLimiter();
  const sseClients = new Set();

  const statePayload = () => {
    const snap = priceFeed?.snapshot?.();
    return {
      ...room.publicState(),
      btcUsd: snap?.price ?? null,
      btcUsdAt: snap?.updatedAt ?? null,
    };
  };

  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  };
  room.on('change', () => broadcast('state', statePayload()));
  room.on('job', (j) => broadcast('job', j));
  room.on('block', (b) => broadcast('block', b));
  const heartbeat = setInterval(() => { if (sseClients.size) broadcast('state', statePayload()); }, 1000);
  heartbeat.unref();

  const clientIp = (req) => (config.trustProxy && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const ip = clientIp(req);
    try {
      if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, node: room.node, chain: config.network });

      if (url.pathname === '/api/state' && req.method === 'GET') return sendJson(res, 200, statePayload());

      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(statePayload())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (url.pathname === '/api/join' && req.method === 'POST') {
        if (!allow(`join:${ip}`, 20)) return sendJson(res, 429, { error: 'Too many join attempts, slow down.' }, { 'Retry-After': '5' });
        const { address } = await readJson(req);
        try {
          const result = await room.join(String(address ?? ''), ip);
          return sendJson(res, 200, result);
        } catch (e) {
          if (e instanceof JoinError) return sendJson(res, e.code === 'full' ? 409 : e.code === 'rate-limited' ? 429 : 400, { error: e.message, code: e.code });
          throw e;
        }
      }

      if (url.pathname === '/api/solo' && req.method === 'POST') {
        if (!allow(`join:${ip}`, 20)) return sendJson(res, 429, { error: 'Too many requests, slow down.' }, { 'Retry-After': '5' });
        const { address } = await readJson(req);
        try {
          const result = await room.startSolo(String(address ?? ''), ip);
          return sendJson(res, 200, result);
        } catch (e) {
          if (e instanceof JoinError) {
            const status = e.code === 'full' ? 409 : (e.code === 'ibd' || e.code === 'node-offline') ? 503 : 400;
            return sendJson(res, status, { error: e.message, code: e.code });
          }
          throw e;
        }
      }

      if (url.pathname === '/api/solo/stop' && req.method === 'POST') {
        const body = await readJson(req);
        const result = room.stopSolo({
          roomId: body.roomId ? String(body.roomId) : null,
          address: body.address ? String(body.address) : null,
          clientId: body.clientId ? String(body.clientId) : null,
        });
        return sendJson(res, 200, result);
      }

      if (url.pathname === '/api/work' && req.method === 'GET') {
        if (!allow(`work:${ip}`, 1200)) return sendJson(res, 429, { error: 'Too many work requests' }, { 'Retry-After': '5' });
        const roomId = url.searchParams.get('roomId') || null;
        const work = room.getWork(roomId);
        if (!work) { res.writeHead(204, SECURITY_HEADERS); return res.end(); }
        return sendJson(res, 200, work);
      }

      if (url.pathname === '/api/transactions' && req.method === 'GET') {
        if (!allow(`txs:${ip}`, 60)) return sendJson(res, 429, { error: 'Too many requests' }, { 'Retry-After': '5' });
        const roomId = url.searchParams.get('roomId') || null;
        const offset = Number.parseInt(url.searchParams.get('offset') || '0', 10);
        const limit = Number.parseInt(url.searchParams.get('limit') || '25', 10);
        const data = await room.getBlockTransactions({ roomId, offset, limit });
        if (!data) { res.writeHead(204, SECURITY_HEADERS); return res.end(); }
        return sendJson(res, 200, data);
      }

      if (url.pathname === '/api/submit' && req.method === 'POST') {
        if (!allow(`submit:${ip}`, 300)) return sendJson(res, 429, { error: 'Too many submissions' }, { 'Retry-After': '5' });
        const body = await readJson(req);
        const result = await room.submit({
          jobId: String(body.jobId),
          extranonce: Number(body.extranonce),
          nonce: Number(body.nonce),
          roomId: body.roomId ? String(body.roomId) : null,
          address: body.address ? String(body.address) : null,
          rate: Number.isFinite(Number(body.rate)) ? Number(body.rate) : null,
        });
        return sendJson(res, 200, result);
      }

      if (url.pathname === '/api/progress' && req.method === 'POST') {
        if (!allow(`progress:${ip}`, 300)) return sendJson(res, 429, { error: 'Too many progress reports' }, { 'Retry-After': '5' });
        const body = await readJson(req);
        return sendJson(res, 200, room.reportProgress(body));
      }

      if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });

      if (req.method === 'GET' && url.pathname === '/.well-known/nostr.json' && config.nostrBot?.pubkey) {
        const pubkey = config.nostrBot.pubkey;
        const body = JSON.stringify({
          names: { _: pubkey, luckynonce: pubkey },
          relays: { [pubkey]: config.nostrBot.relays || [] },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=300',
          ...SECURITY_HEADERS,
        });
        res.end(body);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/.well-known/atproto-did' && config.blueskyBot?.did) {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=300',
          ...SECURITY_HEADERS,
        });
        res.end(config.blueskyBot.did);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/LICENSE') {
        const body = await readFile(join(ROOT, 'LICENSE'));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
        res.end(body);
        return;
      }

      if (req.method === 'GET' && AUDIT_SOURCE_FILES.has(url.pathname)) {
        const body = await readFile(AUDIT_SOURCE_FILES.get(url.pathname));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
        res.end(body);
        return;
      }

      if (req.method === 'GET' && await serveStatic(req, res, url.pathname)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain', ...SECURITY_HEADERS });
      res.end('Not found');
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error('[http]', err);
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Internal error' : err.message });
    }
  });

  server.on('close', () => { clearInterval(heartbeat); for (const r of sseClients) r.end(); });
  return server;
}

// ---------------------------------------------------------------- entrypoint
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const config = loadConfig();
  const rpc = config.rpc.mock
    ? createMockRpc({ networkBlockEveryMs: 4 * 60_000, bits: process.env.MOCK_BITS || '1e7fffff' })
    : createRpcClient(config.rpc);
  const room = new RoomManager({ config, rpc });
  await room.start();
  let stratum = null;
  if (config.stratum?.enabled) {
    stratum = createStratumServer({ config, room });
    room.setStratumProvider(() => stratum.status());
    await stratum.start();
  }
  const priceFeed = createPriceFeed();
  priceFeed.start();
  const xBot = createXBot({ config, room });
  xBot.start();
  const telegramBot = createTelegramBot({ config, room });
  telegramBot.start();
  const blueskyBot = createBlueskyBot({ config, room });
  blueskyBot.start();
  const nostrBot = createNostrBot({ config, room });
  nostrBot.start();
  const server = createServer({ config, room, priceFeed });
  server.listen(config.port, config.host, () => {
    console.log(`LuckyNonce listening on http://${config.host}:${config.port}`);
    console.log(`  network=${config.network}${config.rpc.mock ? ' (MOCK node)' : ` rpc=${config.rpc.url}`}`);
    console.log(`  fee=0% capacity=${config.roomCapacity} round=${config.roundSeconds}s lobby=${config.lobbySeconds}s`);
    const sBound = stratum?.address();
    if (sBound) console.log(`  stratum=stratum+tcp://${sBound.address}:${sBound.port} (AsicBoost + VarDiff)`);
    const xb = xBot.status();
    if (xb.active) console.log(`  xbot=${xb.dryRun ? 'dry-run' : 'enabled'} (${xb.authMode}, chain=${xb.allowedChain})`);
    const tb = telegramBot.status();
    if (tb.active) console.log(`  telegram=${tb.dryRun ? 'dry-run' : 'enabled'} (chat=${tb.chatId || 'unset'}, chain=${tb.allowedChain})`);
    const bb = blueskyBot.status();
    if (bb.active) console.log(`  bluesky=${bb.dryRun ? 'dry-run' : 'enabled'} (id=${bb.identifier || 'unset'}, chain=${bb.allowedChain})`);
    const nb = nostrBot.status();
    if (nb.active) console.log(`  nostr=${nb.dryRun ? 'dry-run' : 'enabled'} (npub=${nb.npub || 'unset'}, relays=${nb.relays.length}, chain=${nb.allowedChain})`);
    const loadedSummary = (room.leaderboard.length || room.blocksFoundTotal)
      ? ` (loaded ${room.leaderboard.length} closest, ${room.blocksFoundTotal} blocks)`
      : '';
    console.log(`  state=${config.stateFile || 'memory-only'}${loadedSummary}`);
    if (config.network === 'mainnet') console.log('  !!! MAINNET MODE: real bitcoin. 0% site fee (100% split among miners). !!!');
  });
  const shutdown = () => { nostrBot.stop(); blueskyBot.stop(); telegramBot.stop(); xBot.stop(); stratum?.stop(); priceFeed.stop(); room.stop(); server.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
