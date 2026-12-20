// SPDX-License-Identifier: MIT
/**
 * Zero-dependency Nostr (NIP-01 / BIP-340 Schnorr) milestone bot.
 *
 * Signs kind:1 notes locally with BIP-340 Schnorr and broadcasts directly to
 * public WebSocket relays with NIP-12 `["t", ...]` hashtag tags so notes are
 * organically discoverable across Damus, Primal, Amethyst, and Nostr clients.
 *
 * Security: never logs `privateKey` or `nsec`.
 */
import { getPublicKey, hexToNpub, normalizePrivateKeyHex, signNostrEvent } from './nostr/bip340.js';

const DAY_MS = 24 * 60 * 60_000;
const RATE_UNITS = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
const DEFAULT_HASHTAGS = ['bitcoin', 'mining', 'bitcoinmining', 'solomining', 'bitaxe', 'opensource', 'luckynonce'];

export const DEFAULT_NOSTR_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.snort.social',
];

function formatBtc(sats) {
  const n = Number(sats || 0) / 1e8;
  return `${n.toFixed(4)} BTC`;
}

function formatRate(hps) {
  const num = Number(hps) || 0;
  let i = 0;
  let v = num;
  while (v >= 1000 && i < RATE_UNITS.length - 1) {
    v /= 1000;
    i += 1;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : v < 100 && i > 0 ? 1 : 0)} ${RATE_UNITS[i]}`;
}

function shortAddr(addr) {
  if (!addr || typeof addr !== 'string') return 'anonymous';
  const s = addr.trim();
  return s.length > 18 ? `${s.slice(0, 12)}…${s.slice(-4)}` : s;
}

function blockExplorerUrl(chain, hash) {
  if (!hash) return null;
  if (chain === 'mainnet') return `https://mempool.space/block/${hash}`;
  if (chain === 'signet') return `https://mempool.space/signet/block/${hash}`;
  if (chain === 'testnet' || chain === 'testnet4') return `https://mempool.space/testnet4/block/${hash}`;
  return null;
}

function baseTags(url) {
  const tags = DEFAULT_HASHTAGS.map((t) => ['t', t]);
  if (url) tags.push(['r', url]);
  return tags;
}

export function formatNostrBlockNote(record, { chain = 'mainnet', siteUrl = 'https://luckynonce.com' } = {}) {
  const height = record?.height ? `#${Number(record.height).toLocaleString('en-US')}` : 'New';
  const total = formatBtc(record?.totalSats || record?.shareSats);
  const splitDesc = record?.solo
    ? '100% solo payout'
    : `split 1/${Math.max(1, record?.participants || 1)} in Room #${record?.roomNumber || 1}`;
  const by = record?.finder ? `Finder: ${shortAddr(record.finder)}\n` : '';
  const hashShort = record?.hash ? `${record.hash.slice(0, 20)}…` : '';
  const url = blockExplorerUrl(chain, record?.hash);
  const link = url || siteUrl;
  const content = [
    `BLOCK FOUND on LuckyNonce! ${height} (${total}, ${splitDesc} · 0% fee)`,
    `${by}Hash: ${hashShort}`,
    link,
    '#bitcoin #bitcoinmining #solomining #bitaxe #opensource',
  ].join('\n');
  const tags = baseTags(link);
  if (url && siteUrl && siteUrl !== url) tags.push(['r', siteUrl]);
  return { content, tags };
}

export function formatNostrClosestHashNote(entry, { siteUrl = 'https://luckynonce.com' } = {}) {
  const zeros = Number(entry?.zeros || 0);
  const height = entry?.height ? ` on block #${Number(entry.height).toLocaleString('en-US')}` : '';
  const miner = entry?.address ? shortAddr(entry.address) : 'miner';
  const rate = entry?.hashrate > 0 ? ` (${formatRate(entry.hashrate)})` : '';
  const hashShort = entry?.hash ? `${entry.hash.slice(0, 20)}…` : '';
  const content = [
    `New #1 closest hash on LuckyNonce: ${zeros} leading zero bits${height}!`,
    hashShort,
    `Miner: ${miner}${rate}`,
    siteUrl,
    '#bitcoin #bitcoinmining #solomining #bitaxe #opensource',
  ].join('\n');
  return { content, tags: baseTags(siteUrl) };
}

export function formatNostrPeakHashrateNote({
  kind = 'group',
  hashrate = 0,
  miners = 1,
  roomNumber = null,
  address = null,
  siteUrl = 'https://luckynonce.com',
  stratumHost = 'luckynonce.com',
  stratumPort = 3333,
} = {}) {
  const rate = formatRate(hashrate);
  if (kind === 'solo') {
    const who = address ? ` by ${shortAddr(address)}` : '';
    const content = [
      `New Solo Hashrate Record on LuckyNonce: ${rate}${who}!`,
      `Mine 100% solo in your browser or point an ASIC at stratum+tcp://${stratumHost}:${stratumPort}`,
      siteUrl,
      '#bitcoin #bitcoinmining #solomining #bitaxe #opensource',
    ].join('\n');
    return { content, tags: baseTags(siteUrl) };
  }
  const roomTag = roomNumber ? `Room #${roomNumber} ` : '';
  const minerLabel = `${miners} ${miners === 1 ? 'miner' : 'miners'}`;
  const content = [
    `New Group Hashrate Record on LuckyNonce: ${rate} (${roomTag}· ${minerLabel})!`,
    '0% fee · 100% split on-chain among up to 15 miners',
    siteUrl,
    '#bitcoin #bitcoinmining #solomining #bitaxe #opensource',
  ].join('\n');
  return { content, tags: baseTags(siteUrl) };
}

function sendToSingleRelay(relay, event, { timeoutMs = 8000, WebSocketImpl = globalThis.WebSocket } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let timer = null;

    const finish = (ok, message = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        try { ws.close(); } catch { /* ignore */ }
      }
      resolve({ relay, ok: Boolean(ok), message: String(message || '') });
    };

    if (typeof WebSocketImpl !== 'function') {
      finish(false, 'WebSocket unavailable');
      return;
    }

    timer = setTimeout(() => finish(false, 'timeout'), timeoutMs);
    timer.unref?.();

    try {
      ws = new WebSocketImpl(relay);
    } catch (err) {
      finish(false, err?.message || 'connect error');
      return;
    }

    const onOpen = () => {
      try {
        ws.send(JSON.stringify(['EVENT', event]));
      } catch (err) {
        finish(false, err?.message || 'send error');
      }
    };

    const onMessage = (ev) => {
      const raw = typeof ev?.data === 'string' ? ev.data : String(ev?.data ?? '');
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (Array.isArray(msg) && msg[0] === 'OK' && msg[1] === event.id) {
        finish(Boolean(msg[2]), msg[3] || '');
      }
    };

    const onError = (err) => {
      finish(false, err?.message || 'relay error');
    };

    const onClose = () => {
      finish(false, 'closed before OK');
    };

    if (typeof ws.addEventListener === 'function') {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onerror = onError;
      ws.onclose = onClose;
    }
  });
}

export async function publishToRelays(event, {
  relays = DEFAULT_NOSTR_RELAYS,
  timeoutMs = 8000,
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  const list = Array.isArray(relays) ? relays.filter(Boolean) : [];
  if (list.length === 0) {
    return { ok: false, acceptedCount: 0, totalRelays: 0, results: [] };
  }
  const results = await Promise.all(list.map((relay) => sendToSingleRelay(relay, event, { timeoutMs, WebSocketImpl })));
  const acceptedCount = results.filter((r) => r.ok).length;
  return { ok: acceptedCount > 0, acceptedCount, totalRelays: list.length, results };
}

export function createNostrBot({
  config,
  room,
  publishImpl = publishToRelays,
  WebSocketImpl = globalThis.WebSocket,
  now = () => Date.now(),
  logger = console,
  pollIntervalMs = 5000,
  blockRetryDelaysMs = [500, 1500],
} = {}) {
  const cfg = config?.nostrBot || {};
  const privKeyHex = normalizePrivateKeyHex(cfg.privateKey || '');
  const pubkey = privKeyHex ? getPublicKey(privKeyHex) : (cfg.pubkey || '');
  const npub = pubkey ? (() => { try { return hexToNpub(pubkey); } catch { return ''; } })() : '';
  const relays = Array.isArray(cfg.relays) && cfg.relays.length > 0 ? cfg.relays : DEFAULT_NOSTR_RELAYS;
  const chainAllowed = config?.network === cfg.allowedChain;
  const active = Boolean(cfg.enabled && (cfg.dryRun || (privKeyHex && relays.length > 0)) && chainAllowed);

  let started = false;
  let pollTimer = null;
  let closestTimer = null;
  let pendingClosest = null;
  let lastClosestAt = 0;
  const lastPeakAt = { group: 0, solo: 0 };
  const lastReportedPeak = { group: 0, solo: 0 };
  const sustain = { group: null, solo: null };
  const nonBlockPostTimes = [];
  let postChain = Promise.resolve();
  let totalPosted = 0;

  function sanitize(msg) {
    let out = String(msg || '');
    if (cfg.privateKey) out = out.replaceAll(cfg.privateKey, '[REDACTED]');
    if (privKeyHex) out = out.replaceAll(privKeyHex, '[REDACTED]');
    return out.slice(0, 200);
  }

  function prunePostTimes(t) {
    const cutoff = t - DAY_MS;
    while (nonBlockPostTimes.length > 0 && nonBlockPostTimes[0] < cutoff) {
      nonBlockPostTimes.shift();
    }
  }

  function canPostNonBlock(t) {
    prunePostTimes(t);
    return nonBlockPostTimes.length < (cfg.maxDailyPosts || 10);
  }

  async function sendNote({ content, tags }, { retries = 0, tag = 'milestone' } = {}) {
    if (cfg.dryRun) {
      totalPosted += 1;
      logger?.info?.(`[nostr] (dry-run ${tag}) ${content.replace(/\n/g, ' | ')}`);
      return { ok: true, dryRun: true };
    }
    if (!privKeyHex) {
      logger?.warn?.(`[nostr] ${tag} skipped: missing or invalid NOSTR_PRIVATE_KEY`);
      return { ok: false };
    }

    const event = signNostrEvent({
      privKeyHex,
      kind: 1,
      content,
      tags,
      createdAt: Math.floor(now() / 1000),
    });

    const maxAttempts = Math.max(1, 1 + retries);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await publishImpl(event, { relays, WebSocketImpl });
        if (res?.ok) {
          totalPosted += 1;
          logger?.info?.(`[nostr] published ${tag} note ${event.id.slice(0, 12)} (${res.acceptedCount}/${res.totalRelays} relays)`);
          return { ok: true, eventId: event.id, acceptedCount: res.acceptedCount };
        }
        if (attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[nostr] ${tag} publish failed (0/${res?.totalRelays ?? relays.length} relays accepted)`);
        return { ok: false };
      } catch (err) {
        if (attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[nostr] ${tag} publish error: ${sanitize(err?.message)}`);
        return { ok: false, error: sanitize(err?.message) };
      }
    }
    return { ok: false };
  }

  function enqueuePost(note, opts = {}) {
    const { onSuccess, ...sendOpts } = opts;
    postChain = postChain
      .then(async () => {
        const result = await sendNote(note, sendOpts);
        if (result?.ok) onSuccess?.(result);
        return result;
      })
      .catch((err) => {
        logger?.warn?.(`[nostr] queue error: ${sanitize(err?.message)}`);
      });
    return postChain;
  }

  const onBlock = (record) => {
    if (!active || !record) return;
    const note = formatNostrBlockNote(record, { chain: config.network, siteUrl: cfg.siteUrl });
    enqueuePost(note, { retries: blockRetryDelaysMs.length, tag: 'block-found' });
  };

  function flushClosest() {
    closestTimer = null;
    const entry = pendingClosest;
    pendingClosest = null;
    if (!active || !entry) return;
    const t = now();
    if (!canPostNonBlock(t)) return;
    if (lastClosestAt > 0 && (t - lastClosestAt) < cfg.closestCooldownMs) return;
    lastClosestAt = t;
    nonBlockPostTimes.push(t);
    const note = formatNostrClosestHashNote(entry, { siteUrl: cfg.siteUrl });
    enqueuePost(note, { retries: 0, tag: 'closest-hash' });
  }

  const onClosestHash = (entry) => {
    if (!active || !entry) return;
    const zeros = Number(entry.zeros || 0);
    if (zeros < (cfg.minClosestBits || 32)) return;
    if (!pendingClosest || entry.hash < pendingClosest.hash) {
      pendingClosest = entry;
    }
    if (cfg.closestDebounceMs <= 0) {
      flushClosest();
      return;
    }
    if (!closestTimer) {
      closestTimer = setTimeout(flushClosest, cfg.closestDebounceMs);
      closestTimer.unref?.();
    }
  };

  function evaluatePeakTrack(kind, candidate, baselinePeak, t) {
    const rate = Number(candidate?.hashrate || 0);
    const minFloor = cfg.minHashrateHps || 100_000_000;
    const ratio = cfg.peakJumpRatio || 1.2;
    const threshold = Math.max(minFloor, (baselinePeak || 0) * ratio);

    if (!candidate || !(rate >= threshold) || !(rate > (baselinePeak || 0))) {
      sustain[kind] = null;
      return;
    }

    if (!sustain[kind]) {
      sustain[kind] = { startedAt: t, best: candidate };
    } else if (rate > Number(sustain[kind].best?.hashrate || 0)) {
      sustain[kind].best = candidate;
    }

    if ((t - sustain[kind].startedAt) < (cfg.sustainMs ?? 20_000)) return;
    if (lastPeakAt[kind] > 0 && (t - lastPeakAt[kind]) < (cfg.peakCooldownMs || 7_200_000)) return;
    if (!canPostNonBlock(t)) return;

    const best = sustain[kind].best;
    sustain[kind] = null;
    lastPeakAt[kind] = t;
    nonBlockPostTimes.push(t);

    const note = formatNostrPeakHashrateNote({
      kind,
      hashrate: best.hashrate,
      miners: best.participants ?? best.miners ?? 1,
      roomNumber: best.roomNumber ?? null,
      address: best.address ?? null,
      siteUrl: cfg.siteUrl,
      stratumHost: cfg.stratumHost,
      stratumPort: cfg.stratumPort || 3333,
    });
    enqueuePost(note, {
      retries: 0,
      tag: `peak-${kind}`,
      onSuccess: () => {
        if (best.hashrate > lastReportedPeak[kind]) {
          lastReportedPeak[kind] = Math.round(best.hashrate);
        }
        if (kind === 'group') {
          room.updatePeakRecords?.({ peakGroupHashrate: best.hashrate });
        } else {
          room.updatePeakRecords?.({ peakSoloHashrate: best.hashrate });
        }
      },
    });
  }

  function checkPeaks() {
    if (!active || !room) return;
    const t = now();
    const topGroup = room.topRoomHashrates?.(1)?.[0] || null;
    const topSolo = (room.topHashrates?.(10) || []).find((e) => e.solo) || null;
    evaluatePeakTrack('group', topGroup, lastReportedPeak.group, t);
    evaluatePeakTrack('solo', topSolo, lastReportedPeak.solo, t);
  }

  return {
    start() {
      if (started) return;
      started = true;
      lastReportedPeak.group = Number(room?.records?.peakGroupHashrate || 0);
      lastReportedPeak.solo = Number(room?.records?.peakSoloHashrate || 0);
      if (!active) return;
      room?.on?.('block', onBlock);
      room?.on?.('closestHash', onClosestHash);
      pollTimer = setInterval(checkPeaks, pollIntervalMs);
      pollTimer.unref?.();
    },

    stop() {
      if (!started) return;
      started = false;
      clearInterval(pollTimer);
      pollTimer = null;
      clearTimeout(closestTimer);
      closestTimer = null;
      pendingClosest = null;
      room?.off?.('block', onBlock);
      room?.off?.('closestHash', onClosestHash);
    },

    checkPeaks,
    flush() { return postChain; },

    status() {
      return {
        enabled: Boolean(cfg.enabled),
        active,
        dryRun: Boolean(cfg.dryRun),
        pubkey: pubkey || null,
        npub: npub || null,
        relays,
        chain: config?.network || null,
        allowedChain: cfg.allowedChain || 'mainnet',
        totalPosted,
      };
    },
  };
}
