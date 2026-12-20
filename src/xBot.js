// SPDX-License-Identifier: MIT
/**
 * Zero-dependency X (@lucky_nonce) milestone bot supporting both:
 *   - OAuth 2.0 User Context (Bearer + automatic refresh_token rotation, Dec 2026+ apps)
 *   - Legacy OAuth 1.0a User Context (HMAC-SHA1)
 *
 * Posts to X API v2 (`POST https://api.x.com/2/tweets`) on:
 *   1. Winning Bitcoin blocks (immediate, bypasses daily non-block cap)
 *   2. New all-time #1 closest hash (debounced & floored by minClosestBits)
 *   3. New sustained all-time peak Group and Solo hashrates
 */
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const TWEETS_URL = 'https://api.x.com/2/tweets';
const OAUTH2_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const DAY_MS = 24 * 60 * 60_000;
const RATE_UNITS = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];

function pctEncode(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function buildOAuth1Header({
  method = 'POST',
  url = TWEETS_URL,
  apiKey,
  apiSecret,
  accessToken,
  accessSecret,
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = randomBytes(16).toString('hex'),
}) {
  const parsed = new URL(url);
  const baseUrl = `${parsed.origin}${parsed.pathname}`;
  const oauthParams = {
    oauth_consumer_key: apiKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp),
    oauth_token: accessToken,
    oauth_version: '1.0',
  };

  const allParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    allParams.push([pctEncode(k), pctEncode(v)]);
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    allParams.push([pctEncode(k), pctEncode(v)]);
  }
  allParams.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  const paramString = allParams.map(([k, v]) => `${k}=${v}`).join('&');
  const baseString = `${method.toUpperCase()}&${pctEncode(baseUrl)}&${pctEncode(paramString)}`;
  const signingKey = `${pctEncode(apiSecret)}&${pctEncode(accessSecret)}`;
  const signature = createHmac('sha1', signingKey).update(baseString).digest('base64');

  const headerPairs = Object.entries({ ...oauthParams, oauth_signature: signature })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${pctEncode(k)}="${pctEncode(v)}"`);
  return `OAuth ${headerPairs.join(', ')}`;
}

function loadOAuth2Token(filePath, logger) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '',
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
      expiresAt: Number.isFinite(Number(parsed.expiresAt)) ? Number(parsed.expiresAt) : 0,
      seedAccessToken: typeof parsed.seedAccessToken === 'string' ? parsed.seedAccessToken : '',
      seedRefreshToken: typeof parsed.seedRefreshToken === 'string' ? parsed.seedRefreshToken : '',
    };
  } catch (err) {
    logger?.warn?.(`[xbot] failed to read OAuth2 token cache: ${err.message}`);
    return null;
  }
}

function saveOAuth2Token(filePath, data, logger) {
  if (!filePath) return false;
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    logger?.warn?.(`[xbot] failed to persist OAuth2 token cache: ${err.message}`);
    return false;
  }
}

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

function clampTweet(text) {
  return text.length <= 280 ? text : `${text.slice(0, 277)}...`;
}

export function formatBlockTweet(record, { chain = 'mainnet', siteUrl = 'https://luckynonce.com' } = {}) {
  const height = record?.height ? `#${Number(record.height).toLocaleString('en-US')}` : 'New';
  const total = formatBtc(record?.totalSats || record?.shareSats);
  const splitDesc = record?.solo
    ? '100% solo payout'
    : `split 1/${Math.max(1, record?.participants || 1)} in Room #${record?.roomNumber || 1}`;
  const by = record?.finder ? `Finder: ${shortAddr(record.finder)}\n` : '';
  const hashShort = record?.hash ? `${record.hash.slice(0, 18)}…` : '';
  const url = blockExplorerUrl(chain, record?.hash);
  const lines = [
    `BLOCK FOUND on LuckyNonce! ${height} (${total}, ${splitDesc} · 0% fee)`,
    `${by}Hash: ${hashShort}`,
    url || siteUrl,
  ];
  return clampTweet(lines.join('\n'));
}

export function formatClosestHashTweet(entry, { siteUrl = 'https://luckynonce.com' } = {}) {
  const zeros = Number(entry?.zeros || 0);
  const height = entry?.height ? ` on block #${Number(entry.height).toLocaleString('en-US')}` : '';
  const miner = entry?.address ? shortAddr(entry.address) : 'miner';
  const rate = entry?.hashrate > 0 ? ` (${formatRate(entry.hashrate)})` : '';
  const hashShort = entry?.hash ? `${entry.hash.slice(0, 20)}…` : '';
  return clampTweet([
    `New #1 closest hash on LuckyNonce: ${zeros} leading zero bits${height}!`,
    `${hashShort}`,
    `Miner: ${miner}${rate}`,
    siteUrl,
  ].join('\n'));
}

export function formatPeakHashrateTweet({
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
    return clampTweet([
      `New Solo Hashrate Record on LuckyNonce: ${rate}${who}!`,
      `Mine 100% solo in your browser or point an ASIC at stratum+tcp://${stratumHost}:${stratumPort}`,
      siteUrl,
    ].join('\n'));
  }
  const roomTag = roomNumber ? `Room #${roomNumber} ` : '';
  const minerLabel = `${miners} ${miners === 1 ? 'miner' : 'miners'}`;
  return clampTweet([
    `New Group Hashrate Record on LuckyNonce: ${rate} (${roomTag}· ${minerLabel})!`,
    `0% fee · 100% split on-chain among up to 15 miners`,
    siteUrl,
  ].join('\n'));
}

export function createXBot({
  config,
  room,
  fetchImpl = fetch,
  now = () => Date.now(),
  logger = console,
  pollIntervalMs = 5000,
  blockRetryDelaysMs = [500, 1500],
} = {}) {
  const xCfg = config?.xBot || {};
  const seedAccess = xCfg.oauth2AccessToken || '';
  const seedRefresh = xCfg.oauth2RefreshToken || '';
  const persisted = loadOAuth2Token(xCfg.oauth2TokenFile, logger);
  const envMatchesSeed = Boolean(
    persisted
    && persisted.seedRefreshToken === seedRefresh
    && persisted.seedAccessToken === seedAccess
    && (persisted.accessToken || persisted.refreshToken),
  );
  const oauth2 = envMatchesSeed
    ? { accessToken: persisted.accessToken, refreshToken: persisted.refreshToken, expiresAt: persisted.expiresAt }
    : { accessToken: seedAccess, refreshToken: seedRefresh, expiresAt: 0 };

  const hasOAuth2 = Boolean(oauth2.accessToken || (oauth2.refreshToken && xCfg.clientId));
  const hasOAuth1 = Boolean(xCfg.apiKey && xCfg.apiSecret && xCfg.accessToken && xCfg.accessSecret);
  const authMode = hasOAuth2 ? 'oauth2' : (hasOAuth1 ? 'oauth1' : 'none');
  const chainAllowed = config?.network === xCfg.allowedChain;
  const active = Boolean(xCfg.enabled && (xCfg.dryRun || authMode !== 'none') && chainAllowed);

  let started = false;
  let pollTimer = null;
  let closestTimer = null;
  let pendingClosest = null;
  let lastClosestAt = 0;
  const lastPeakAt = { group: 0, solo: 0 };
  const sustain = { group: null, solo: null };
  const nonBlockPostTimes = [];
  let postChain = Promise.resolve();
  let totalPosted = 0;

  function prunePostTimes(t) {
    const cutoff = t - DAY_MS;
    while (nonBlockPostTimes.length > 0 && nonBlockPostTimes[0] < cutoff) {
      nonBlockPostTimes.shift();
    }
  }

  function canPostNonBlock(t) {
    prunePostTimes(t);
    return nonBlockPostTimes.length < (xCfg.maxDailyPosts || 10);
  }

  async function refreshOAuth2Token() {
    if (!oauth2.refreshToken || !xCfg.clientId) return false;
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: oauth2.refreshToken,
        client_id: xCfg.clientId,
      });
      const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
      if (xCfg.clientSecret) {
        headers.Authorization = `Basic ${Buffer.from(`${xCfg.clientId}:${xCfg.clientSecret}`).toString('base64')}`;
      }
      const res = await fetchImpl(OAUTH2_TOKEN_URL, {
        method: 'POST',
        headers,
        body: body.toString(),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        logger?.warn?.(`[xbot] OAuth2 refresh failed HTTP ${res.status}: ${errBody.slice(0, 200)}`);
        return false;
      }
      const data = await res.json();
      if (!data?.access_token) return false;
      oauth2.accessToken = String(data.access_token);
      if (data.refresh_token) oauth2.refreshToken = String(data.refresh_token);
      const ttlSec = Number(data.expires_in) || 7200;
      oauth2.expiresAt = now() + ttlSec * 1000;
      saveOAuth2Token(xCfg.oauth2TokenFile, {
        accessToken: oauth2.accessToken,
        refreshToken: oauth2.refreshToken,
        expiresAt: oauth2.expiresAt,
        seedAccessToken: seedAccess,
        seedRefreshToken: seedRefresh,
      }, logger);
      logger?.info?.('[xbot] refreshed OAuth2 token');
      return true;
    } catch (err) {
      logger?.warn?.(`[xbot] OAuth2 refresh error: ${err.message}`);
      return false;
    }
  }

  async function buildAuthHeader() {
    if (authMode === 'oauth2') {
      if (!oauth2.accessToken || (oauth2.expiresAt > 0 && now() >= oauth2.expiresAt - 60_000)) {
        await refreshOAuth2Token();
      }
      return oauth2.accessToken ? `Bearer ${oauth2.accessToken}` : null;
    }
    return buildOAuth1Header({
      method: 'POST',
      url: TWEETS_URL,
      apiKey: xCfg.apiKey,
      apiSecret: xCfg.apiSecret,
      accessToken: xCfg.accessToken,
      accessSecret: xCfg.accessSecret,
      timestamp: String(Math.floor(now() / 1000)),
    });
  }

  async function sendTweet(text, { retries = 0, tag = 'milestone' } = {}) {
    if (xCfg.dryRun) {
      totalPosted += 1;
      logger?.info?.(`[xbot] (dry-run ${tag}) ${text.replace(/\n/g, ' | ')}`);
      return { ok: true, dryRun: true };
    }
    const maxAttempts = Math.max(1, 1 + retries);
    let refreshedOn401 = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const auth = await buildAuthHeader();
        if (!auth) {
          logger?.warn?.(`[xbot] ${tag} skipped: missing X credentials`);
          return { ok: false };
        }
        const res = await fetchImpl(TWEETS_URL, {
          method: 'POST',
          headers: {
            Authorization: auth,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ text }),
        });
        if (res.ok) {
          totalPosted += 1;
          logger?.info?.(`[xbot] posted ${tag} tweet (${text.length} chars)`);
          return { ok: true };
        }
        if (res.status === 401 && authMode === 'oauth2' && !refreshedOn401 && oauth2.refreshToken && xCfg.clientId) {
          refreshedOn401 = true;
          const ok = await refreshOAuth2Token();
          if (ok) {
            attempt -= 1;
            continue;
          }
        }
        const errBody = await res.text().catch(() => '');
        const transient = res.status >= 500 || res.status === 429;
        if (transient && attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[xbot] ${tag} post failed HTTP ${res.status}: ${errBody.slice(0, 200)}`);
        return { ok: false, status: res.status };
      } catch (err) {
        if (attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[xbot] ${tag} post error: ${err.message}`);
        return { ok: false, error: err.message };
      }
    }
    return { ok: false };
  }

  function enqueuePost(text, opts = {}) {
    const { onSuccess, ...sendOpts } = opts;
    postChain = postChain
      .then(async () => {
        const result = await sendTweet(text, sendOpts);
        if (result?.ok) onSuccess?.(result);
        return result;
      })
      .catch((err) => {
        logger?.warn?.(`[xbot] queue error: ${err.message}`);
      });
    return postChain;
  }

  const onBlock = (record) => {
    if (!active || !record) return;
    const text = formatBlockTweet(record, { chain: config.network, siteUrl: xCfg.siteUrl });
    enqueuePost(text, { retries: blockRetryDelaysMs.length, tag: 'block-found' });
  };

  function flushClosest() {
    closestTimer = null;
    const entry = pendingClosest;
    pendingClosest = null;
    if (!active || !entry) return;
    const t = now();
    if (!canPostNonBlock(t)) return;
    if (lastClosestAt > 0 && (t - lastClosestAt) < xCfg.closestCooldownMs) return;
    lastClosestAt = t;
    nonBlockPostTimes.push(t);
    const text = formatClosestHashTweet(entry, { siteUrl: xCfg.siteUrl });
    enqueuePost(text, { retries: 0, tag: 'closest-hash' });
  }

  const onClosestHash = (entry) => {
    if (!active || !entry) return;
    const zeros = Number(entry.zeros || 0);
    if (zeros < (xCfg.minClosestBits || 32)) return;
    if (!pendingClosest || entry.hash < pendingClosest.hash) {
      pendingClosest = entry;
    }
    if (xCfg.closestDebounceMs <= 0) {
      flushClosest();
      return;
    }
    if (!closestTimer) {
      closestTimer = setTimeout(flushClosest, xCfg.closestDebounceMs);
      closestTimer.unref?.();
    }
  };

  function evaluatePeakTrack(kind, candidate, persistedPeak, t) {
    const rate = Number(candidate?.hashrate || 0);
    const minFloor = xCfg.minHashrateHps || 100_000_000;
    const ratio = xCfg.peakJumpRatio || 1.2;
    const threshold = Math.max(minFloor, (persistedPeak || 0) * ratio);

    if (!candidate || !(rate >= threshold) || !(rate > (persistedPeak || 0))) {
      sustain[kind] = null;
      return;
    }

    if (!sustain[kind]) {
      sustain[kind] = { startedAt: t, best: candidate };
    } else if (rate > Number(sustain[kind].best?.hashrate || 0)) {
      sustain[kind].best = candidate;
    }

    if ((t - sustain[kind].startedAt) < (xCfg.sustainMs ?? 20_000)) return;
    if (lastPeakAt[kind] > 0 && (t - lastPeakAt[kind]) < (xCfg.peakCooldownMs || 7_200_000)) return;
    if (!canPostNonBlock(t)) return;

    const best = sustain[kind].best;
    sustain[kind] = null;
    lastPeakAt[kind] = t;
    nonBlockPostTimes.push(t);

    const text = formatPeakHashrateTweet({
      kind,
      hashrate: best.hashrate,
      miners: best.participants ?? best.miners ?? 1,
      roomNumber: best.roomNumber ?? null,
      address: best.address ?? null,
      siteUrl: xCfg.siteUrl,
      stratumHost: xCfg.stratumHost,
      stratumPort: xCfg.stratumPort || 3333,
    });
    enqueuePost(text, {
      retries: 0,
      tag: `peak-${kind}`,
      onSuccess: () => {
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
    const records = room.records || { peakGroupHashrate: 0, peakSoloHashrate: 0 };
    evaluatePeakTrack('group', topGroup, records.peakGroupHashrate || 0, t);
    evaluatePeakTrack('solo', topSolo, records.peakSoloHashrate || 0, t);
  }

  return {
    start() {
      if (started) return;
      started = true;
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
        enabled: Boolean(xCfg.enabled),
        active,
        authMode,
        dryRun: Boolean(xCfg.dryRun),
        chain: config?.network || null,
        allowedChain: xCfg.allowedChain || 'mainnet',
        totalPosted,
      };
    },
  };
}
