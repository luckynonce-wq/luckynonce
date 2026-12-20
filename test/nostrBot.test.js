import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { createMockRpc } from '../src/mockRpc.js';
import { RoomManager } from '../src/roomManager.js';
import {
  getPublicKey,
  signSchnorr,
  verifySchnorr,
  hexToNpub,
  hexToNsec,
  decodeBech32Key,
  normalizePrivateKeyHex,
  computeEventId,
  signNostrEvent,
} from '../src/nostr/bip340.js';
import {
  formatNostrBlockNote,
  formatNostrClosestHashNote,
  formatNostrPeakHashrateNote,
  publishToRelays,
  createNostrBot,
} from '../src/nostrBot.js';
import { createBlueskyBot } from '../src/blueskyBot.js';

const quiet = { info() {}, warn() {}, error() {} };

// Official BIP-340 test vectors 0, 1, 2, 3
// https://github.com/bitcoin/bips/blob/master/bip-0340/test-vectors.csv
const BIP340_VECTORS = [
  {
    sk: '0000000000000000000000000000000000000000000000000000000000000003',
    pk: 'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9',
    aux: '0000000000000000000000000000000000000000000000000000000000000000',
    msg: '0000000000000000000000000000000000000000000000000000000000000000',
    sig: 'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0',
  },
  {
    sk: 'B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF',
    pk: 'DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659',
    aux: '0000000000000000000000000000000000000000000000000000000000000001',
    msg: '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89',
    sig: '6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A',
  },
  {
    sk: 'C90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B14E5C9',
    pk: 'DD308AFEC5777E13121FA72B9CC1B7CC0139715309B086C960E18FD969774EB8',
    aux: 'C87AA53824B4D7AE2EB035A2B5BBBCCC080E76CDC6D1692C4B0B62D798E6D906',
    msg: '7E2D58D8B3BCDF1ABADEC7829054F90DDA9805AAB56C77333024B9D0A508B75C',
    sig: '5831AAEED7B44BB74E5EAB94BA9D4294C49BCF2A60728D8B4C200F50DD313C1BAB745879A5AD954A72C45A91C3A51D3C7ADEA98D82F8481E0E1E03674A6F3FB7',
  },
  {
    sk: '0B432B2677937381AEF05BB02A66ECD012773062CF3FA2549E44F58ED2401710',
    pk: '25D1DFF95105F5253C4022F628A996AD3A0D95FBF21D468A1B33F8C160D8F517',
    aux: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
    msg: 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
    sig: '7EB0509757E246F19449885651611CB965ECC1A187DD51B64FDA1EDC9637D5EC97582B9CB13DB3933705B32BA982AF5AF25FD78881EBB32771FC5922EFC66EA3',
  },
];

// Fixed valid test private key (vector 0)
const TEST_SK = '0000000000000000000000000000000000000000000000000000000000000003';
const TEST_PK = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';

function makeConfig(overrides = {}) {
  return loadConfig({
    BITCOIN_NETWORK: 'mainnet',
    ALLOW_MAINNET: 'true',
    BITCOIN_RPC_MOCK: 'false',
    STRATUM_PUBLIC_HOST: 'luckynonce.com',
    STRATUM_PORT: '3333',
    NOSTR_BOT_ENABLED: 'true',
    NOSTR_BOT_ALLOWED_CHAIN: 'mainnet',
    NOSTR_PRIVATE_KEY: TEST_SK,
    NOSTR_RELAYS: 'wss://relay1.test,wss://relay2.test',
    NOSTR_BOT_MIN_CLOSEST_BITS: '32',
    NOSTR_BOT_MIN_HASHRATE_HPS: '100000000',
    NOSTR_BOT_PEAK_JUMP_RATIO: '1.2',
    NOSTR_BOT_SUSTAIN_SECONDS: '20',
    NOSTR_BOT_CLOSEST_DEBOUNCE_SECONDS: '0',
    NOSTR_BOT_CLOSEST_COOLDOWN_MINUTES: '60',
    NOSTR_BOT_PEAK_COOLDOWN_MINUTES: '120',
    NOSTR_BOT_MAX_DAILY_POSTS: '10',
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

test('BIP-340 Schnorr matches official test vectors 0, 1, 2, 3 and rejects tampered sigs', () => {
  for (let i = 0; i < BIP340_VECTORS.length; i++) {
    const v = BIP340_VECTORS[i];
    const pk = getPublicKey(v.sk);
    assert.equal(pk, v.pk.toLowerCase(), `vector ${i} pubkey`);
    const sig = signSchnorr(v.msg, v.sk, v.aux);
    assert.equal(sig, v.sig.toLowerCase(), `vector ${i} signature`);
    assert.equal(verifySchnorr(sig, v.msg, pk), true, `vector ${i} verify`);

    // Tampered last byte must fail verification
    const badSig = sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
    assert.equal(verifySchnorr(badSig, v.msg, pk), false, `vector ${i} tampered sig`);
  }
});

test('NIP-19 npub/nsec encoding round-trips and NIP-01 event signature verifies', () => {
  const npub = hexToNpub(TEST_PK);
  const nsec = hexToNsec(TEST_SK);
  assert.ok(npub.startsWith('npub1'));
  assert.ok(nsec.startsWith('nsec1'));
  assert.deepEqual(decodeBech32Key(npub), { hrp: 'npub', hex: TEST_PK });
  assert.deepEqual(decodeBech32Key(nsec), { hrp: 'nsec', hex: TEST_SK });
  assert.equal(normalizePrivateKeyHex(TEST_SK), TEST_SK);
  assert.equal(normalizePrivateKeyHex(nsec), TEST_SK);
  assert.equal(normalizePrivateKeyHex('not-a-key'), '');

  const ev = signNostrEvent({
    privKeyHex: nsec,
    kind: 1,
    content: 'hello nostr',
    tags: [['t', 'bitcoin']],
    createdAt: 1_700_000_000,
  });
  assert.equal(ev.pubkey, TEST_PK);
  assert.equal(ev.id, computeEventId(ev));
  assert.equal(verifySchnorr(ev.sig, ev.id, ev.pubkey), true);
});

test('Nostr note formatters include NIP-12 t hashtag tags and r link tags', () => {
  const block = formatNostrBlockNote({
    height: 980_950,
    hash: '00000000000000000001abcdeffedcba0123456789abcdef0123456789abcdef',
    totalSats: '315000000',
    solo: false,
    participants: 5,
    roomNumber: 2,
    finder: 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297',
  });
  assert.match(block.content, /BLOCK FOUND on LuckyNonce! #980,950/);
  assert.ok(block.tags.some(([k, v]) => k === 't' && v === 'bitcoinmining'));
  assert.ok(block.tags.some(([k, v]) => k === 't' && v === 'solomining'));
  assert.ok(block.tags.some(([k, v]) => k === 'r' && v.includes('mempool.space/block/')));

  const closest = formatNostrClosestHashNote({ zeros: 40, height: 980_951, hashrate: 500_000_000, hash: '0000000000ff' });
  assert.match(closest.content, /40 leading zero bits/);
  assert.ok(closest.tags.some(([k, v]) => k === 't' && v === 'bitaxe'));

  const peak = formatNostrPeakHashrateNote({ kind: 'group', hashrate: 750_000_000, miners: 3, roomNumber: 1 });
  assert.match(peak.content, /750 MH\/s.*3 miners/);
  assert.ok(peak.tags.some(([k, v]) => k === 't' && v === 'luckynonce'));
});

test('publishToRelays handles OK, rejection, and timeout cleanly', async () => {
  const ev = signNostrEvent({ privKeyHex: TEST_SK, kind: 1, content: 'hi', tags: [], createdAt: 1_700_000_000 });
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.closed = false;
      queueMicrotask(() => {
        if (url.includes('ok-relay')) {
          this.onopen?.();
        } else if (url.includes('rej-relay')) {
          this.onopen?.();
        }
        // timeout-relay never responds
      });
    }
    send(raw) {
      const parsed = JSON.parse(raw);
      assert.equal(parsed[0], 'EVENT');
      queueMicrotask(() => {
        if (this.url.includes('ok-relay')) {
          this.onmessage?.({ data: JSON.stringify(['OK', ev.id, true, '']) });
        } else if (this.url.includes('rej-relay')) {
          this.onmessage?.({ data: JSON.stringify(['OK', ev.id, false, 'blocked']) });
        }
      });
    }
    close() { this.closed = true; }
  }

  const res = await publishToRelays(ev, {
    relays: ['wss://ok-relay', 'wss://rej-relay', 'wss://timeout-relay'],
    timeoutMs: 30,
    WebSocketImpl: MockWebSocket,
  });
  assert.equal(res.ok, true);
  assert.equal(res.acceptedCount, 1);
  assert.equal(res.totalRelays, 3);
  assert.equal(res.results.find((r) => r.relay === 'wss://rej-relay').ok, false);
  assert.equal(res.results.find((r) => r.relay === 'wss://timeout-relay').message, 'timeout');
});

test('nostrBot lifecycle: allowedChain, redacts private key, cooldown, peaks, failure safety, block bypass', async () => {
  // allowedChain guard & status redaction
  const signetCfg = makeConfig({ BITCOIN_NETWORK: 'signet', ALLOW_MAINNET: 'false' });
  const room = new MockRoom();
  const sBot = createNostrBot({ config: signetCfg, room, publishImpl: async () => ({ ok: true, acceptedCount: 1, totalRelays: 1 }), logger: quiet });
  sBot.start();
  const st = sBot.status();
  assert.equal(st.active, false);
  assert.equal('privateKey' in st, false);
  assert.equal(JSON.stringify(st).includes(TEST_SK), false);
  assert.equal(st.pubkey, TEST_PK);
  sBot.stop();

  let clock = 1_700_000_000_000;
  let failMode = true;
  let attempts = 0;
  const published = [];
  const bot = createNostrBot({
    config: makeConfig({ NOSTR_BOT_MAX_DAILY_POSTS: '3' }),
    room,
    now: () => clock,
    blockRetryDelaysMs: [5, 5],
    publishImpl: async (ev) => {
      attempts += 1;
      if (failMode) return { ok: false, acceptedCount: 0, totalRelays: 2 };
      if (ev.content.startsWith('BLOCK FOUND') && attempts === 4) {
        return { ok: false, acceptedCount: 0, totalRelays: 2 };
      }
      published.push(ev);
      return { ok: true, acceptedCount: 2, totalRelays: 2 };
    },
    logger: quiet,
  });
  bot.start();

  // Failure must NOT persist peakGroupHashrate
  room._groupTop = [{ hashrate: 300_000_000, participants: 4, roomNumber: 1 }];
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(room.records.peakGroupHashrate, 0);

  // Recovery after cooldown succeeds & persists
  failMode = false;
  clock += 121 * 60_000;
  bot.checkPeaks();
  clock += 21_000;
  bot.checkPeaks();
  await bot.flush();
  assert.equal(published.length, 1);
  assert.match(published[0].content, /300 MH\/s.*4 miners/);
  assert.equal(verifySchnorr(published[0].sig, published[0].id, published[0].pubkey), true);
  assert.equal(room.records.peakGroupHashrate, 300_000_000);

  // Closest hash uses slot #2 of daily cap, next suppressed, block bypasses & retries
  room.emit('closestHash', { zeros: 36, hash: '0000000008' + 'f'.repeat(54), height: 101 });
  await bot.flush();
  assert.equal(published.length, 2);

  clock += 61 * 60_000;
  room.emit('closestHash', { zeros: 38, hash: '0000000002' + 'f'.repeat(54), height: 102 });
  await bot.flush();
  assert.equal(published.length, 2);

  room.emit('block', { height: 103, hash: '0'.repeat(64), totalSats: '315000000', solo: true, participants: 1 });
  await bot.flush();
  assert.equal(published.length, 3);
  assert.match(published[2].content, /BLOCK FOUND/);
  bot.stop();
});

test('Bluesky and Nostr running together BOTH post the same peak without starving each other', async () => {
  let clock = 1_700_000_000_000;
  const room = new MockRoom();
  const bskyPosts = [];
  const nostrPosts = [];

  const bsky = createBlueskyBot({
    config: loadConfig({
      BITCOIN_NETWORK: 'mainnet', ALLOW_MAINNET: 'true', BITCOIN_RPC_MOCK: 'false',
      BLUESKY_BOT_ENABLED: 'true', BLUESKY_IDENTIFIER: 'luckynonce.com', BLUESKY_APP_PASSWORD: 'pw',
    }, { dotenv: false }),
    room,
    now: () => clock,
    fetchImpl: async (url, opts) => {
      if (url.endsWith('com.atproto.server.createSession')) {
        return new Response(JSON.stringify({ did: 'did:plc:abc', accessJwt: 'jwt', refreshJwt: 'rjwt' }), { status: 200 });
      }
      bskyPosts.push(JSON.parse(opts.body).record.text);
      return new Response(JSON.stringify({ uri: 'at://x/y/1' }), { status: 200 });
    },
    logger: quiet,
  });

  const nostr = createNostrBot({
    config: makeConfig(),
    room,
    now: () => clock,
    publishImpl: async (ev) => {
      nostrPosts.push(ev.content);
      return { ok: true, acceptedCount: 2, totalRelays: 2 };
    },
    logger: quiet,
  });

  bsky.start();
  nostr.start();

  room._groupTop = [{ hashrate: 500_000_000, participants: 2, roomNumber: 1 }];
  bsky.checkPeaks();
  nostr.checkPeaks();
  clock += 21_000;
  // Bluesky completes first and calls room.updatePeakRecords({ peakGroupHashrate: 500_000_000 })
  bsky.checkPeaks();
  await bsky.flush();
  assert.equal(bskyPosts.length, 1);
  assert.equal(room.records.peakGroupHashrate, 500_000_000);

  // Nostr must STILL post because it tracks its own lastReportedPeak baseline
  nostr.checkPeaks();
  await nostr.flush();
  assert.equal(nostrPosts.length, 1);

  bsky.stop();
  nostr.stop();
});

test('server serves /.well-known/nostr.json (with CORS *) and /.well-known/atproto-did', async () => {
  const config = loadConfig({
    BITCOIN_NETWORK: 'regtest',
    BITCOIN_RPC_MOCK: 'true',
    STATE_FILE: 'none',
    NOSTR_PUBKEY: TEST_PK,
    NOSTR_RELAYS: 'wss://relay.damus.io,wss://nos.lol',
    BLUESKY_DID: 'did:plc:luckynonceverify',
  }, { dotenv: false });
  const rpc = createMockRpc();
  const room = new RoomManager({ config, rpc, logger: quiet });
  await room.pollTip();
  const server = createServer({ config, room });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/.well-known/nostr.json`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('access-control-allow-origin'), '*');
    const j1 = await r1.json();
    assert.equal(j1.names._, TEST_PK);
    assert.equal(j1.names.luckynonce, TEST_PK);
    assert.deepEqual(j1.relays[TEST_PK], ['wss://relay.damus.io', 'wss://nos.lol']);

    const r2 = await fetch(`http://127.0.0.1:${port}/.well-known/atproto-did`);
    assert.equal(r2.status, 200);
    assert.match(r2.headers.get('content-type') || '', /text\/plain/);
    assert.equal(await r2.text(), 'did:plc:luckynonceverify');
  } finally {
    server.close();
    room.stop();
  }
});
