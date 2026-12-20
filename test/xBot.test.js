import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { loadPersistedState, savePersistedState } from '../src/persistence.js';
import {
  buildOAuth1Header,
  formatBlockTweet,
  formatClosestHashTweet,
  formatPeakHashrateTweet,
  createXBot,
} from '../src/xBot.js';

const quiet = { info() {}, warn() {}, error() {} };

function makeConfig(overrides = {}) {
  return loadConfig({
    BITCOIN_NETWORK: 'mainnet',
    ALLOW_MAINNET: 'true',
    BITCOIN_RPC_MOCK: 'false',
    STRATUM_PUBLIC_HOST: 'luckynonce.com',
    STRATUM_PORT: '3333',
    X_BOT_ENABLED: 'true',
    X_BOT_ALLOWED_CHAIN: 'mainnet',
    X_API_KEY: 'test_consumer_key',
    X_API_SECRET: 'test_consumer_secret',
    X_ACCESS_TOKEN: 'test_access_token',
    X_ACCESS_SECRET: 'test_access_secret',
    X_BOT_MIN_CLOSEST_BITS: '32',
    X_BOT_MIN_HASHRATE_HPS: '100000000',
    X_BOT_PEAK_JUMP_RATIO: '1.2',
    X_BOT_SUSTAIN_SECONDS: '20',
    X_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
    X_BOT_CLOSEST_COOLDOWN_MINUTES: '60',
    X_BOT_PEAK_COOLDOWN_MINUTES: '120',
    X_BOT_MAX_DAILY_POSTS: '10',
    ...overrides,
  }, { dotenv: false });
}

class MockRoom extends EventEmitter {
  constructor() {
    super();
    this.records = { peakGroupHashrate: 0, peakSoloHashrate: 0 };
    this._groupTop = [];
    this._indivTop = [];
  }
  topRoomHashrates() { return this._groupTop; }
  topHashrates() { return this._indivTop; }
  updatePeakRecords({ peakGroupHashrate, peakSoloHashrate } = {}) {
    if (Number.isFinite(peakGroupHashrate) && peakGroupHashrate > this.records.peakGroupHashrate) {
      this.records.peakGroupHashrate = Math.round(peakGroupHashrate);
    }
    if (Number.isFinite(peakSoloHashrate) && peakSoloHashrate > this.records.peakSoloHashrate) {
      this.records.peakSoloHashrate = Math.round(peakSoloHashrate);
    }
  }
}

test('buildOAuth1Header produces valid RFC 5849 OAuth 1.0a HMAC-SHA1 header', () => {
  const hdr = buildOAuth1Header({
    method: 'POST',
    url: 'https://api.x.com/2/tweets',
    apiKey: 'xvz1evFS4wEEPTGEFPHBog',
    apiSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
    accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
    accessSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    timestamp: '1318622958',
    nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
  });
  assert.ok(hdr.startsWith('OAuth '));
  assert.match(hdr, /oauth_consumer_key="xvz1evFS4wEEPTGEFPHBog"/);
  assert.match(hdr, /oauth_nonce="kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg"/);
  assert.match(hdr, /oauth_signature_method="HMAC-SHA1"/);
  assert.match(hdr, /oauth_timestamp="1318622958"/);
  assert.match(hdr, /oauth_token="370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb"/);
  assert.match(hdr, /oauth_version="1\.0"/);
  assert.match(hdr, /oauth_signature="[A-Za-z0-9%+/=]+"/);
  // Deterministic given fixed inputs
  const hdr2 = buildOAuth1Header({
    method: 'POST',
    url: 'https://api.x.com/2/tweets',
    apiKey: 'xvz1evFS4wEEPTGEFPHBog',
    apiSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
    accessToken: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb',
    accessSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    timestamp: '1318622958',
    nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg',
  });
  assert.equal(hdr, hdr2);
});

test('tweet formatters stay <= 280 chars and include expected details', () => {
  const longTaproot = 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297';
  const blockShared = formatBlockTweet({
    height: 980_700,
    hash: '00000000000000000001abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '315000000',
    solo: false,
    participants: 15,
    roomNumber: 2,
    finder: longTaproot,
  });
  assert.ok(blockShared.length <= 280, `len=${blockShared.length}`);
  assert.match(blockShared, /BLOCK FOUND on LuckyNonce! #980,700/);
  assert.match(blockShared, /split 1\/15 in Room #2/);
  assert.match(blockShared, /https:\/\/mempool\.space\/block\/00000000/);

  const blockSolo = formatBlockTweet({
    height: 980_701,
    hash: '00000000000000000002abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '314000000',
    solo: true,
    participants: 1,
    finder: longTaproot,
  });
  assert.ok(blockSolo.length <= 280);
  assert.match(blockSolo, /100% solo payout/);

  const closest = formatClosestHashTweet({
    zeros: 36,
    height: 980_702,
    address: longTaproot,
    hashrate: 485_000_000,
    hash: '0000000001abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  });
  assert.ok(closest.length <= 280);
  assert.match(closest, /36 leading zero bits/);
  assert.match(closest, /485 MH\/s/);

  const groupPeak = formatPeakHashrateTweet({
    kind: 'group',
    hashrate: 1_500_000_000_000,
    miners: 4,
    roomNumber: 1,
  });
  assert.ok(groupPeak.length <= 280);
  assert.match(groupPeak, /1\.50 TH\/s/);
  assert.match(groupPeak, /Room #1/);

  const soloPeak = formatPeakHashrateTweet({
    kind: 'solo',
    hashrate: 512_000_000,
    address: longTaproot,
  });
  assert.ok(soloPeak.length <= 280);
  assert.match(soloPeak, /Solo Hashrate Record/);
  assert.match(soloPeak, /512 MH\/s/);
});

test('xBot enforces allowedChain guard and remains inactive on testnet/signet', async () => {
  const cfg = loadConfig({
    BITCOIN_NETWORK: 'signet',
    BITCOIN_RPC_MOCK: 'false',
    X_BOT_ENABLED: 'true',
    X_BOT_ALLOWED_CHAIN: 'mainnet',
    X_API_KEY: 'k', X_API_SECRET: 's', X_ACCESS_TOKEN: 't', X_ACCESS_SECRET: 'a',
  }, { dotenv: false });
  const posted = [];
  const room = new MockRoom();
  const bot = createXBot({
    config: cfg,
    room,
    fetchImpl: async (_url, opts) => { posted.push(JSON.parse(opts.body).text); return new Response('{}', { status: 201 }); },
    logger: quiet,
  });
  bot.start();
  assert.equal(bot.status().active, false);
  room.emit('block', { height: 1, hash: 'a'.repeat(64), totalSats: '5000000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(posted.length, 0);
  bot.stop();
});

test('xBot filters closestHash below minBits, debounces climbs, and respects cooldown', async () => {
  let clock = 1_700_000_000_000;
  const posted = [];
  const room = new MockRoom();
  const bot = createXBot({
    config: makeConfig({ X_BOT_CLOSEST_DEBOUNCE_SECONDS: '1', X_BOT_CLOSEST_COOLDOWN_MINUTES: '60' }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => { posted.push(JSON.parse(opts.body).text); return new Response('{}', { status: 201 }); },
    logger: quiet,
  });
  bot.start();

  // Below 32 bits -> ignored
  room.emit('closestHash', { zeros: 28, hash: '0000000' + 'f'.repeat(57), height: 100 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(posted.length, 0);

  // Use 0ms debounce instance for deterministic climb/cooldown test
  bot.stop();
  const bot2 = createXBot({
    config: makeConfig({ X_BOT_CLOSEST_DEBOUNCE_SECONDS: '0', X_BOT_CLOSEST_COOLDOWN_MINUTES: '60' }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => { posted.push(JSON.parse(opts.body).text); return new Response('{}', { status: 201 }); },
    logger: quiet,
  });
  bot2.start();
  room.emit('closestHash', { zeros: 34, hash: '000000002' + 'f'.repeat(55), height: 100 });
  await bot2.flush();
  assert.equal(posted.length, 1);
  assert.match(posted[0], /34 leading zero bits/);

  // Inside 60m cooldown -> suppressed
  clock += 10 * 60_000;
  room.emit('closestHash', { zeros: 36, hash: '0000000001' + 'f'.repeat(54), height: 101 });
  await bot2.flush();
  assert.equal(posted.length, 1);

  // Past 60m cooldown -> posts new record
  clock += 60 * 60_000;
  room.emit('closestHash', { zeros: 38, hash: '00000000004' + 'f'.repeat(53), height: 102 });
  await bot2.flush();
  assert.equal(posted.length, 2);
  assert.match(posted[1], /38 leading zero bits/);
  bot2.stop();

  // Verify debounce coalesces rapid climbs (34b -> 37b) into one post with highest zeros
  const postedDebounced = [];
  const baseCfg = makeConfig({ X_BOT_CLOSEST_COOLDOWN_MINUTES: '0' });
  baseCfg.xBot.closestDebounceMs = 25;
  const botDeb = createXBot({
    config: baseCfg,
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => { postedDebounced.push(JSON.parse(opts.body).text); return new Response('{}', { status: 201 }); },
    logger: quiet,
  });
  botDeb.start();
  room.emit('closestHash', { zeros: 34, hash: '000000002' + 'f'.repeat(55), height: 103 });
  room.emit('closestHash', { zeros: 37, hash: '00000000004' + 'f'.repeat(53), height: 103 });
  await new Promise((r) => setTimeout(r, 60));
  await botDeb.flush();
  assert.equal(postedDebounced.length, 1);
  assert.match(postedDebounced[0], /37 leading zero bits/);
  botDeb.stop();
});

test('xBot requires sustained +20% peaks for Group & Solo hashrates and persists records', async () => {
  let clock = 1_700_000_000_000;
  const posted = [];
  const room = new MockRoom();
  const bot = createXBot({
    config: makeConfig({ X_BOT_SUSTAIN_SECONDS: '20', X_BOT_PEAK_COOLDOWN_MINUTES: '120', X_BOT_MIN_HASHRATE_HPS: '100000000' }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => { posted.push(JSON.parse(opts.body).text); return new Response('{}', { status: 201 }); },
    logger: quiet,
  });
  bot.start();

  // Transient spike lasts 10s then drops below floor -> must NOT post
  room._groupTop = [{ hashrate: 300_000_000, miners: 3, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 10_000;
  bot.checkPeaks();
  room._groupTop = [{ hashrate: 50_000_000, miners: 1, roomNumber: 1 }];
  clock += 10_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(posted.length, 0);
  assert.equal(room.records.peakGroupHashrate, 0);

  // Sustained Group 300 MH/s AND Solo 450 MH/s for >= 20s -> posts both & updates room.records
  room._groupTop = [{ hashrate: 300_000_000, miners: 3, roomNumber: 1 }];
  room._indivTop = [{ solo: true, hashrate: 450_000_000, address: 'bc1qsolo00000000000000000000001' }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(posted.length, 2);
  assert.match(posted[0], /Group Hashrate Record.*300 MH\/s/);
  assert.match(posted[1], /Solo Hashrate Record.*450 MH\/s/);
  assert.equal(room.records.peakGroupHashrate, 300_000_000);
  assert.equal(room.records.peakSoloHashrate, 450_000_000);

  // 10% higher (330 MH/s < 300 * 1.2 = 360) even past cooldown -> suppressed
  clock += 130 * 60_000;
  room._groupTop = [{ hashrate: 330_000_000, miners: 3, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 25_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(posted.length, 2);

  // 400 MH/s (>= 360) sustained 20s -> posts new Group record
  room._groupTop = [{ hashrate: 400_000_000, miners: 5, roomNumber: 2 }];
  bot.checkPeaks();
  clock += 25_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(posted.length, 3);
  assert.match(posted[2], /Group Hashrate Record.*400 MH\/s/);
  assert.equal(room.records.peakGroupHashrate, 400_000_000);
  bot.stop();

  // Persistence round-trip check for records
  const dir = mkdtempSync(join(tmpdir(), 'ln-xbot-'));
  try {
    const file = join(dir, 'state-mainnet.json');
    savePersistedState(file, {
      network: 'mainnet',
      updatedAt: clock,
      leaderboard: [],
      blocksFound: [],
      blocksFoundTotal: 0,
      blocksEarnedSats: '0',
      records: room.records,
    });
    const loaded = loadPersistedState(file, { network: 'mainnet' });
    assert.deepEqual(loaded.records, { peakGroupHashrate: 400_000_000, peakSoloHashrate: 450_000_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('xBot caps non-block posts per 24h while block-found bypasses cap and retries transient HTTP errors', async () => {
  let clock = 1_700_000_000_000;
  const posted = [];
  let attempts = 0;
  const room = new MockRoom();
  const bot = createXBot({
    config: makeConfig({
      X_BOT_MAX_DAILY_POSTS: '1',
      X_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
      X_BOT_CLOSEST_COOLDOWN_MINUTES: '0',
    }),
    room,
    now: () => clock,
    blockRetryDelaysMs: [5, 5],
    fetchImpl: async (_url, opts) => {
      attempts += 1;
      const body = JSON.parse(opts.body);
      if (body.text.startsWith('BLOCK FOUND') && attempts === 2) {
        return new Response('temporary overload', { status: 503 });
      }
      posted.push(body.text);
      return new Response('{}', { status: 201 });
    },
    logger: quiet,
  });
  bot.start();

  // First non-block post uses up the daily cap of 1
  room.emit('closestHash', { zeros: 33, hash: '000000008' + 'f'.repeat(55), height: 200 });
  await bot.flush();
  assert.equal(posted.length, 1);

  // Second non-block post within 24h is suppressed
  clock += 60_000;
  room.emit('closestHash', { zeros: 35, hash: '000000002' + 'f'.repeat(55), height: 201 });
  await bot.flush();
  assert.equal(posted.length, 1);

  // Block found bypasses daily cap AND retries once after 503
  room.emit('block', { height: 202, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(posted.length, 2);
  assert.match(posted[1], /BLOCK FOUND/);
  bot.stop();
});

test('xBot supports OAuth 2.0 Bearer auth, auto-refresh on 401, rotation persistence, and restart reload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ln-xoauth2-'));
  const tokenFile = join(dir, 'x-oauth2-token.json');
  try {
    let clock = 1_700_000_000_000;
    const cfg = loadConfig({
      BITCOIN_NETWORK: 'mainnet',
      ALLOW_MAINNET: 'true',
      BITCOIN_RPC_MOCK: 'false',
      X_BOT_ENABLED: 'true',
      X_BOT_ALLOWED_CHAIN: 'mainnet',
      X_CLIENT_ID: 'cid_123',
      X_CLIENT_SECRET: 'csec_456',
      X_OAUTH2_ACCESS_TOKEN: 'initial_access',
      X_OAUTH2_REFRESH_TOKEN: 'initial_refresh',
      X_OAUTH2_TOKEN_FILE: tokenFile,
    }, { dotenv: false });

    const calls = [];
    const room = new MockRoom();
    const bot = createXBot({
      config: cfg,
      room,
      now: () => clock,
      fetchImpl: async (url, opts) => {
        calls.push({ url, auth: opts.headers.Authorization, body: opts.body });
        if (url.endsWith('/2/oauth2/token')) {
          return new Response(JSON.stringify({
            access_token: 'rotated_access_2',
            refresh_token: 'rotated_refresh_2',
            expires_in: 7200,
          }), { status: 200 });
        }
        // First tweet attempt rejects initial_access with 401, triggering auto-refresh + retry
        if (opts.headers.Authorization === 'Bearer initial_access') {
          return new Response('expired', { status: 401 });
        }
        return new Response(JSON.stringify({ data: { id: '999' } }), { status: 201 });
      },
      logger: quiet,
    });
    assert.equal(bot.status().authMode, 'oauth2');
    assert.equal(bot.status().active, true);
    bot.start();

    room.emit('block', { height: 980800, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
    await bot.flush();

    assert.equal(calls.length, 3);
    assert.equal(calls[0].auth, 'Bearer initial_access');
    assert.equal(calls[1].url, 'https://api.x.com/2/oauth2/token');
    assert.equal(calls[1].auth, `Basic ${Buffer.from('cid_123:csec_456').toString('base64')}`);
    assert.match(calls[1].body, /grant_type=refresh_token/);
    assert.match(calls[1].body, /refresh_token=initial_refresh/);
    assert.equal(calls[2].auth, 'Bearer rotated_access_2');
    bot.stop();

    const saved = JSON.parse(readFileSync(tokenFile, 'utf8'));
    assert.equal(saved.accessToken, 'rotated_access_2');
    assert.equal(saved.refreshToken, 'rotated_refresh_2');
    assert.equal(saved.seedRefreshToken, 'initial_refresh');

    // Simulate container restart with the same seed env vars -> must load rotated_access_2 from disk
    const restartCalls = [];
    const bot2 = createXBot({
      config: cfg,
      room,
      now: () => clock + 30_000,
      fetchImpl: async (url, opts) => {
        restartCalls.push({ url, auth: opts.headers.Authorization });
        return new Response('{}', { status: 201 });
      },
      logger: quiet,
    });
    bot2.start();
    room.emit('block', { height: 980801, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
    await bot2.flush();
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].auth, 'Bearer rotated_access_2');
    bot2.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('xBot persists peak records only after tweet succeeds and reads participants count', async () => {
  let clock = 1_700_000_000_000;
  let shouldFail = true;
  const posted = [];
  const room = new MockRoom();
  const bot = createXBot({
    config: makeConfig({
      X_BOT_SUSTAIN_SECONDS: '20',
      X_BOT_PEAK_COOLDOWN_MINUTES: '120',
      X_BOT_MIN_HASHRATE_HPS: '100000000',
    }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => {
      if (shouldFail) {
        return new Response('unauthorized', { status: 401 });
      }
      posted.push(JSON.parse(opts.body).text);
      return new Response('{}', { status: 201 });
    },
    logger: quiet,
  });
  bot.start();

  // Candidate shaped like roomManager.topRoomHashrates(): uses `participants`, not `miners`
  room._groupTop = [{ hashrate: 300_000_000, participants: 4, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();

  // Failed post must NOT advance persisted peakGroupHashrate
  assert.equal(posted.length, 0);
  assert.equal(room.records.peakGroupHashrate, 0);

  // After cooldown elapses and API recovers, post succeeds, records update, and tweet includes "4 miners"
  shouldFail = false;
  clock += 121 * 60_000;
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();

  assert.equal(posted.length, 1);
  assert.match(posted[0], /4 miners/);
  assert.equal(room.records.peakGroupHashrate, 300_000_000);
  bot.stop();
});
