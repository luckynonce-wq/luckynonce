import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import {
  extractBlueskyFacets,
  formatBlueskyBlockPost,
  formatBlueskyClosestHashPost,
  formatBlueskyPeakHashratePost,
  createBlueskyBot,
} from '../src/blueskyBot.js';

const quiet = { info() {}, warn() {}, error() {} };

function makeConfig(overrides = {}) {
  return loadConfig({
    BITCOIN_NETWORK: 'mainnet',
    ALLOW_MAINNET: 'true',
    BITCOIN_RPC_MOCK: 'false',
    STRATUM_PUBLIC_HOST: 'luckynonce.com',
    STRATUM_PORT: '3333',
    BLUESKY_BOT_ENABLED: 'true',
    BLUESKY_BOT_ALLOWED_CHAIN: 'mainnet',
    BLUESKY_SERVICE: 'https://bsky.social',
    BLUESKY_IDENTIFIER: 'luckynonce.com',
    BLUESKY_APP_PASSWORD: 'xxxx-yyyy-SECRET-zzzz',
    BLUESKY_DID: 'did:plc:luckynonce123',
    BLUESKY_BOT_MIN_CLOSEST_BITS: '32',
    BLUESKY_BOT_MIN_HASHRATE_HPS: '100000000',
    BLUESKY_BOT_PEAK_JUMP_RATIO: '1.2',
    BLUESKY_BOT_SUSTAIN_SECONDS: '20',
    BLUESKY_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
    BLUESKY_BOT_CLOSEST_COOLDOWN_MINUTES: '60',
    BLUESKY_BOT_PEAK_COOLDOWN_MINUTES: '120',
    BLUESKY_BOT_MAX_DAILY_POSTS: '10',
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

test('extractBlueskyFacets computes exact UTF-8 byte offsets with multi-byte characters', () => {
  // '·' is 2 bytes in UTF-8, '…' is 3 bytes in UTF-8
  const text = 'Block · Hash 0000…abcd\nhttps://luckynonce.com\n#Bitcoin #SoloMining';
  const facets = extractBlueskyFacets(text);
  assert.equal(facets.length, 3);

  const buf = Buffer.from(text, 'utf8');
  assert.equal(buf.subarray(facets[0].index.byteStart, facets[0].index.byteEnd).toString('utf8'), 'https://luckynonce.com');
  assert.equal(facets[0].features[0].$type, 'app.bsky.richtext.facet#link');
  assert.equal(facets[0].features[0].uri, 'https://luckynonce.com');

  assert.equal(buf.subarray(facets[1].index.byteStart, facets[1].index.byteEnd).toString('utf8'), '#Bitcoin');
  assert.equal(facets[1].features[0].$type, 'app.bsky.richtext.facet#tag');
  assert.equal(facets[1].features[0].tag, 'Bitcoin');

  assert.equal(buf.subarray(facets[2].index.byteStart, facets[2].index.byteEnd).toString('utf8'), '#SoloMining');
  assert.equal(facets[2].features[0].tag, 'SoloMining');
});

test('Bluesky post formatters stay <= 300 chars and include hashtags & links', () => {
  const longTaproot = 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297';
  const blockShared = formatBlueskyBlockPost({
    height: 980_950,
    hash: '00000000000000000001abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '315000000',
    solo: false,
    participants: 15,
    roomNumber: 2,
    finder: longTaproot,
  });
  assert.ok(blockShared.length <= 300);
  assert.match(blockShared, /BLOCK FOUND on LuckyNonce! #980,950/);
  assert.match(blockShared, /#Bitcoin #BitcoinMining #SoloMining #OpenSource/);
  assert.match(blockShared, /https:\/\/mempool\.space\/block\/00000000/);

  const closest = formatBlueskyClosestHashPost({
    zeros: 40,
    height: 980_951,
    address: longTaproot,
    hashrate: 625_000_000,
    hash: '0000000000abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  });
  assert.ok(closest.length <= 300);
  assert.match(closest, /40 leading zero bits/);
  assert.match(closest, /625 MH\/s/);

  const groupPeak = formatBlueskyPeakHashratePost({
    kind: 'group',
    hashrate: 1_250_000_000,
    miners: 4,
    roomNumber: 1,
  });
  assert.ok(groupPeak.length <= 300);
  assert.match(groupPeak, /1\.25 GH\/s/);
  assert.match(groupPeak, /4 miners/);

  const soloPeak = formatBlueskyPeakHashratePost({
    kind: 'solo',
    hashrate: 500_000_000,
    address: longTaproot,
  });
  assert.ok(soloPeak.length <= 300);
  assert.match(soloPeak, /Solo Hashrate Record/);
});

test('blueskyBot enforces allowedChain guard and hides appPassword in status()', async () => {
  const cfg = makeConfig({ BITCOIN_NETWORK: 'signet', ALLOW_MAINNET: 'false' });
  const calls = [];
  const room = new MockRoom();
  const bot = createBlueskyBot({
    config: cfg,
    room,
    fetchImpl: async (url) => { calls.push(url); return new Response('{}', { status: 200 }); },
    logger: quiet,
  });
  bot.start();
  const st = bot.status();
  assert.equal(st.active, false);
  assert.equal('appPassword' in st, false);
  assert.equal(JSON.stringify(st).includes('SECRET'), false);

  room.emit('block', { height: 1, hash: 'a'.repeat(64), totalSats: '5000000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(calls.length, 0);
  bot.stop();
});

test('blueskyBot handles createSession, createRecord facets, and auto-refresh on ExpiredToken', async () => {
  let clock = 1_700_000_000_000;
  const calls = [];
  const room = new MockRoom();
  let expiredOnce = false;
  const bot = createBlueskyBot({
    config: makeConfig({ BLUESKY_BOT_CLOSEST_DEBOUNCE_SECONDS: '0', BLUESKY_BOT_CLOSEST_COOLDOWN_MINUTES: '0' }),
    room,
    now: () => clock,
    fetchImpl: async (url, opts) => {
      calls.push({ url, auth: opts.headers?.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith('com.atproto.server.createSession')) {
        return new Response(JSON.stringify({ did: 'did:plc:abc', handle: 'luckynonce.com', accessJwt: 'jwt_1', refreshJwt: 'rjwt_1' }), { status: 200 });
      }
      if (url.endsWith('com.atproto.server.refreshSession')) {
        return new Response(JSON.stringify({ did: 'did:plc:abc', handle: 'luckynonce.com', accessJwt: 'jwt_2', refreshJwt: 'rjwt_2' }), { status: 200 });
      }
      if (url.endsWith('com.atproto.repo.createRecord') && !expiredOnce && opts.headers?.Authorization === 'Bearer jwt_1') {
        expiredOnce = true;
        return new Response(JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' }), { status: 400 });
      }
      return new Response(JSON.stringify({ uri: 'at://did:plc:abc/app.bsky.feed.post/1' }), { status: 200 });
    },
    logger: quiet,
  });
  bot.start();

  room.emit('closestHash', { zeros: 36, hash: '0000000008' + 'f'.repeat(54), height: 980950 });
  await bot.flush();

  const createRec = calls.filter((c) => c.url.endsWith('com.atproto.repo.createRecord'));
  assert.equal(createRec.length, 2);
  assert.equal(createRec[0].auth, 'Bearer jwt_1');
  assert.equal(createRec[1].auth, 'Bearer jwt_2');
  assert.ok(createRec[1].body.record.facets.length >= 5);
  assert.equal(calls.some((c) => c.url.endsWith('com.atproto.server.refreshSession')), true);
  assert.equal(bot.status().totalPosted, 1);
  bot.stop();
});

test('blueskyBot handles closestHash cooldown, sustained peaks with participants, failure safety, and block bypass', async () => {
  let clock = 1_700_000_000_000;
  let shouldFail = true;
  let attempts = 0;
  const posts = [];
  const room = new MockRoom();
  const bot = createBlueskyBot({
    config: makeConfig({
      BLUESKY_BOT_MAX_DAILY_POSTS: '3',
      BLUESKY_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
      BLUESKY_BOT_CLOSEST_COOLDOWN_MINUTES: '60',
      BLUESKY_BOT_SUSTAIN_SECONDS: '20',
      BLUESKY_BOT_PEAK_COOLDOWN_MINUTES: '120',
    }),
    room,
    now: () => clock,
    blockRetryDelaysMs: [5, 5],
    fetchImpl: async (url, opts) => {
      if (url.endsWith('com.atproto.server.createSession')) {
        return new Response(JSON.stringify({ did: 'did:plc:abc', accessJwt: 'jwt', refreshJwt: 'rjwt' }), { status: 200 });
      }
      const body = JSON.parse(opts.body);
      attempts += 1;
      if (shouldFail) return new Response('server error', { status: 500 });
      if (body.record.text.startsWith('BLOCK FOUND') && attempts === 4) {
        return new Response('temporary', { status: 503 });
      }
      posts.push(body.record.text);
      return new Response(JSON.stringify({ uri: 'at://x/y/1' }), { status: 200 });
    },
    logger: quiet,
  });
  bot.start();

  // Below 32 bits ignored
  room.emit('closestHash', { zeros: 25, hash: '000000' + 'f'.repeat(58), height: 100 });
  await bot.flush();
  assert.equal(posts.length, 0);

  // Peak failure must NOT update peakGroupHashrate
  room._groupTop = [{ hashrate: 300_000_000, participants: 4, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(room.records.peakGroupHashrate, 0);

  // Recovery after cooldown succeeds & formats 4 miners
  shouldFail = false;
  clock += 121 * 60_000;
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(posts.length, 1);
  assert.match(posts[0], /300 MH\/s.*4 miners/);
  assert.equal(room.records.peakGroupHashrate, 300_000_000);

  // Daily cap is 2: 2nd post succeeds via closestHash, 3rd suppressed, block bypasses & retries 503
  room.emit('closestHash', { zeros: 36, hash: '0000000008' + 'f'.repeat(54), height: 101 });
  await bot.flush();
  assert.equal(posts.length, 2);

  clock += 61 * 60_000;
  room.emit('closestHash', { zeros: 38, hash: '0000000002' + 'f'.repeat(54), height: 102 });
  await bot.flush();
  assert.equal(posts.length, 2);

  room.emit('block', { height: 103, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(posts.length, 3);
  assert.match(posts[2], /BLOCK FOUND/);
  bot.stop();
});
