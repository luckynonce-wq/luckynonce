import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import {
  escapeHtml,
  formatTelegramBlockMessage,
  formatTelegramClosestHashMessage,
  formatTelegramPeakHashrateMessage,
  createTelegramBot,
} from '../src/telegramBot.js';

const quiet = { info() {}, warn() {}, error() {} };

function makeConfig(overrides = {}) {
  return loadConfig({
    BITCOIN_NETWORK: 'mainnet',
    ALLOW_MAINNET: 'true',
    BITCOIN_RPC_MOCK: 'false',
    STRATUM_PUBLIC_HOST: 'luckynonce.com',
    STRATUM_PORT: '3333',
    TELEGRAM_BOT_ENABLED: 'true',
    TELEGRAM_BOT_ALLOWED_CHAIN: 'mainnet',
    TELEGRAM_BOT_TOKEN: '123456:SECRET_TOKEN_VALUE',
    TELEGRAM_CHAT_ID: '@luckynonce_test',
    TELEGRAM_BOT_MIN_CLOSEST_BITS: '32',
    TELEGRAM_BOT_MIN_HASHRATE_HPS: '100000000',
    TELEGRAM_BOT_PEAK_JUMP_RATIO: '1.2',
    TELEGRAM_BOT_SUSTAIN_SECONDS: '20',
    TELEGRAM_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
    TELEGRAM_BOT_CLOSEST_COOLDOWN_MINUTES: '60',
    TELEGRAM_BOT_PEAK_COOLDOWN_MINUTES: '120',
    TELEGRAM_BOT_MAX_DAILY_POSTS: '10',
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

test('Telegram HTML formatters escape input and include expected details', () => {
  assert.equal(escapeHtml('<a & b>'), '&lt;a &amp; b&gt;');

  const longTaproot = 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297';
  const blockShared = formatTelegramBlockMessage({
    height: 980_950,
    hash: '00000000000000000001abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '315000000',
    solo: false,
    participants: 12,
    roomNumber: 3,
    finder: longTaproot,
  });
  assert.match(blockShared, /<b>BLOCK FOUND on LuckyNonce!<\/b> #980,950/);
  assert.match(blockShared, /split 1\/12 in Room #3/);
  assert.match(blockShared, /3\.1500 BTC/);
  assert.match(blockShared, /https:\/\/mempool\.space\/block\/00000000/);

  const blockSolo = formatTelegramBlockMessage({
    height: 980_951,
    hash: '00000000000000000002abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '314000000',
    solo: true,
    participants: 1,
    finder: '<bad&addr>',
  });
  assert.match(blockSolo, /100% solo payout/);
  assert.match(blockSolo, /&lt;bad&amp;addr&gt;/);

  const closest = formatTelegramClosestHashMessage({
    zeros: 41,
    height: 980_952,
    address: longTaproot,
    hashrate: 625_000_000,
    hash: '00000000004abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  });
  assert.match(closest, /41 leading zero bits/);
  assert.match(closest, /625 MH\/s/);

  const groupPeak = formatTelegramPeakHashrateMessage({
    kind: 'group',
    hashrate: 1_250_000_000,
    miners: 4,
    roomNumber: 2,
  });
  assert.match(groupPeak, /1\.25 GH\/s/);
  assert.match(groupPeak, /Room #2 · 4 miners/);

  const soloPeak = formatTelegramPeakHashrateMessage({
    kind: 'solo',
    hashrate: 512_000_000,
    address: longTaproot,
  });
  assert.match(soloPeak, /Solo Hashrate Record/);
  assert.match(soloPeak, /512 MH\/s/);
  assert.match(soloPeak, /stratum\+tcp:\/\/luckynonce\.com:3333/);
});

test('telegramBot enforces allowedChain guard and hides botToken in status()', async () => {
  const cfg = makeConfig({ BITCOIN_NETWORK: 'signet', ALLOW_MAINNET: 'false' });
  const calls = [];
  const room = new MockRoom();
  const bot = createTelegramBot({
    config: cfg,
    room,
    fetchImpl: async (url, opts) => { calls.push({ url, opts }); return new Response('{"ok":true}', { status: 200 }); },
    logger: quiet,
  });
  bot.start();
  const st = bot.status();
  assert.equal(st.active, false);
  assert.equal('botToken' in st, false);
  assert.equal(JSON.stringify(st).includes('SECRET_TOKEN_VALUE'), false);

  room.emit('block', { height: 1, hash: 'a'.repeat(64), totalSats: '5000000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(calls.length, 0);
  bot.stop();
});

test('telegramBot filters closestHash below minBits, debounces climbs, and respects cooldown', async () => {
  let clock = 1_700_000_000_000;
  const sent = [];
  const room = new MockRoom();
  const bot = createTelegramBot({
    config: makeConfig({ TELEGRAM_BOT_CLOSEST_DEBOUNCE_SECONDS: '0', TELEGRAM_BOT_CLOSEST_COOLDOWN_MINUTES: '60' }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => {
      sent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), { status: 200 });
    },
    logger: quiet,
  });
  bot.start();

  // Below 32 bits -> ignored
  room.emit('closestHash', { zeros: 28, hash: '0000000' + 'f'.repeat(57), height: 100 });
  await bot.flush();
  assert.equal(sent.length, 0);

  // Above 32 bits -> posts with disable_web_page_preview: true
  room.emit('closestHash', { zeros: 35, hash: '000000001' + 'f'.repeat(55), height: 100 });
  await bot.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, '@luckynonce_test');
  assert.equal(sent[0].parse_mode, 'HTML');
  assert.equal(sent[0].disable_web_page_preview, true);
  assert.match(sent[0].text, /35 leading zero bits/);

  // Inside 60m cooldown -> suppressed
  clock += 10 * 60_000;
  room.emit('closestHash', { zeros: 37, hash: '00000000004' + 'f'.repeat(53), height: 101 });
  await bot.flush();
  assert.equal(sent.length, 1);

  // Past 60m cooldown -> posts
  clock += 60 * 60_000;
  room.emit('closestHash', { zeros: 38, hash: '00000000002' + 'f'.repeat(53), height: 102 });
  await bot.flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /38 leading zero bits/);
  bot.stop();

  // Debounce coalescing check
  const debSent = [];
  const debCfg = makeConfig({ TELEGRAM_BOT_CLOSEST_COOLDOWN_MINUTES: '0' });
  debCfg.telegramBot.closestDebounceMs = 25;
  const botDeb = createTelegramBot({
    config: debCfg,
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => {
      debSent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    logger: quiet,
  });
  botDeb.start();
  room.emit('closestHash', { zeros: 34, hash: '000000002' + 'f'.repeat(55), height: 103 });
  room.emit('closestHash', { zeros: 39, hash: '00000000001' + 'f'.repeat(53), height: 103 });
  await new Promise((r) => setTimeout(r, 60));
  await botDeb.flush();
  assert.equal(debSent.length, 1);
  assert.match(debSent[0].text, /39 leading zero bits/);
  botDeb.stop();
});

test('telegramBot requires sustained +20% peaks, reads participants, and only persists on success', async () => {
  let clock = 1_700_000_000_000;
  let shouldFail = true;
  const sent = [];
  const logs = [];
  const room = new MockRoom();
  const bot = createTelegramBot({
    config: makeConfig({ TELEGRAM_BOT_SUSTAIN_SECONDS: '20', TELEGRAM_BOT_PEAK_COOLDOWN_MINUTES: '120' }),
    room,
    now: () => clock,
    fetchImpl: async (_url, opts) => {
      if (shouldFail) {
        return new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found 123456:SECRET_TOKEN_VALUE' }), { status: 400 });
      }
      sent.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  bot.start();

  // Failure must NOT persist peakGroupHashrate and MUST redact botToken from logs
  room._groupTop = [{ hashrate: 300_000_000, participants: 4, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(sent.length, 0);
  assert.equal(room.records.peakGroupHashrate, 0);
  assert.ok(logs.length > 0);
  assert.equal(logs.some((l) => l.includes('SECRET_TOKEN_VALUE')), false);
  assert.equal(logs.some((l) => l.includes('[REDACTED]')), true);

  // Recovery after cooldown persists records and formats "4 miners"
  shouldFail = false;
  clock += 121 * 60_000;
  room._indivTop = [{ solo: true, hashrate: 450_000_000, address: 'bc1qsolo00000000000000000000001' }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /Group Hashrate Record.*300 MH\/s.*4 miners/);
  assert.match(sent[1].text, /Solo Hashrate Record.*450 MH\/s/);
  assert.equal(room.records.peakGroupHashrate, 300_000_000);
  assert.equal(room.records.peakSoloHashrate, 450_000_000);
  bot.stop();
});

test('telegramBot caps non-block posts per 24h while block bypasses cap, previews links, and retries 503', async () => {
  let clock = 1_700_000_000_000;
  const sent = [];
  let attempts = 0;
  const room = new MockRoom();
  const bot = createTelegramBot({
    config: makeConfig({
      TELEGRAM_BOT_MAX_DAILY_POSTS: '1',
      TELEGRAM_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
      TELEGRAM_BOT_CLOSEST_COOLDOWN_MINUTES: '0',
    }),
    room,
    now: () => clock,
    blockRetryDelaysMs: [5, 5],
    fetchImpl: async (_url, opts) => {
      attempts += 1;
      const body = JSON.parse(opts.body);
      if (body.text.includes('BLOCK FOUND') && attempts === 2) {
        return new Response(JSON.stringify({ ok: false, description: 'overload' }), { status: 503 });
      }
      sent.push(body);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    logger: quiet,
  });
  bot.start();

  // First non-block post fills daily cap
  room.emit('closestHash', { zeros: 33, hash: '000000008' + 'f'.repeat(55), height: 200 });
  await bot.flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].disable_web_page_preview, true);

  // Second non-block post suppressed
  clock += 60_000;
  room.emit('closestHash', { zeros: 35, hash: '000000002' + 'f'.repeat(55), height: 201 });
  await bot.flush();
  assert.equal(sent.length, 1);

  // Block bypasses cap, enables preview, retries once after 503
  room.emit('block', { height: 202, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /BLOCK FOUND/);
  assert.equal(sent[1].disable_web_page_preview, false);
  bot.stop();
});
