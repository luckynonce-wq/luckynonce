// SPDX-License-Identifier: MIT
/**
 * Zero-dependency Bluesky (AT Protocol) milestone bot.
 *
 * Posts rich-text milestones with exact UTF-8 byte-offset link & hashtag facets
 * (`app.bsky.richtext.facet#link` and `#tag`) so posts appear natively in
 * Bluesky hashtag searches and custom feeds.
 *
 * Security: never logs `appPassword`, `accessJwt`, or `refreshJwt`.
 */

const DAY_MS = 24 * 60 * 60_000;
const MAX_POST_CHARS = 300;
const RATE_UNITS = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
const LINK_RE = /https?:\/\/[^\s)]+/g;
const TAG_RE = /(?:^|[\s(])#([A-Za-z][A-Za-z0-9_]{0,63})/g;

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

function clampPost(text) {
  return text.length <= MAX_POST_CHARS ? text : `${text.slice(0, MAX_POST_CHARS - 3)}...`;
}

function sanitizeSecret(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    if (s) out = out.replaceAll(s, '[REDACTED]');
  }
  return out.slice(0, 200);
}

/**
 * Extract AT Protocol rich-text facets using exact UTF-8 byte offsets.
 */
export function extractBlueskyFacets(text) {
  const str = String(text || '');
  const facets = [];

  for (const match of str.matchAll(LINK_RE)) {
    const uri = match[0];
    const startIdx = match.index ?? 0;
    const byteStart = Buffer.byteLength(str.slice(0, startIdx), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(uri, 'utf8');
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri }],
    });
  }

  for (const match of str.matchAll(TAG_RE)) {
    const full = match[0];
    const tag = match[1];
    const hashOffset = full.indexOf('#');
    const startIdx = (match.index ?? 0) + hashOffset;
    const rawTag = `#${tag}`;
    const byteStart = Buffer.byteLength(str.slice(0, startIdx), 'utf8');
    const byteEnd = byteStart + Buffer.byteLength(rawTag, 'utf8');
    facets.push({
      index: { byteStart, byteEnd },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag }],
    });
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets;
}

export function formatBlueskyBlockPost(record, { chain = 'mainnet', siteUrl = 'https://luckynonce.com' } = {}) {
  const height = record?.height ? `#${Number(record.height).toLocaleString('en-US')}` : 'New';
  const total = formatBtc(record?.totalSats || record?.shareSats);
  const splitDesc = record?.solo
    ? '100% solo payout'
    : `split 1/${Math.max(1, record?.participants || 1)} in Room #${record?.roomNumber || 1}`;
  const by = record?.finder ? `Finder: ${shortAddr(record.finder)}\n` : '';
  const hashShort = record?.hash ? `${record.hash.slice(0, 18)}…` : '';
  const url = blockExplorerUrl(chain, record?.hash);
  return clampPost([
    `BLOCK FOUND on LuckyNonce! ${height} (${total}, ${splitDesc} · 0% fee)`,
    `${by}Hash: ${hashShort}`,
    url || siteUrl,
    '#Bitcoin #BitcoinMining #SoloMining #OpenSource',
  ].join('\n'));
}

export function formatBlueskyClosestHashPost(entry, { siteUrl = 'https://luckynonce.com' } = {}) {
  const zeros = Number(entry?.zeros || 0);
  const height = entry?.height ? ` on block #${Number(entry.height).toLocaleString('en-US')}` : '';
  const miner = entry?.address ? shortAddr(entry.address) : 'miner';
  const rate = entry?.hashrate > 0 ? ` (${formatRate(entry.hashrate)})` : '';
  const hashShort = entry?.hash ? `${entry.hash.slice(0, 20)}…` : '';
  return clampPost([
    `New #1 closest hash on LuckyNonce: ${zeros} leading zero bits${height}!`,
    hashShort,
    `Miner: ${miner}${rate}`,
    siteUrl,
    '#Bitcoin #BitcoinMining #SoloMining #OpenSource',
  ].join('\n'));
}

export function formatBlueskyPeakHashratePost({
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
    return clampPost([
      `New Solo Hashrate Record on LuckyNonce: ${rate}${who}!`,
      `Mine 100% solo in your browser or point an ASIC at stratum+tcp://${stratumHost}:${stratumPort}`,
      siteUrl,
      '#Bitcoin #BitcoinMining #SoloMining #OpenSource',
    ].join('\n'));
  }
  const roomTag = roomNumber ? `Room #${roomNumber} ` : '';
  const minerLabel = `${miners} ${miners === 1 ? 'miner' : 'miners'}`;
  return clampPost([
    `New Group Hashrate Record on LuckyNonce: ${rate} (${roomTag}· ${minerLabel})!`,
    '0% fee · 100% split on-chain among up to 15 miners',
    siteUrl,
    '#Bitcoin #BitcoinMining #SoloMining #OpenSource',
  ].join('\n'));
}

export function createBlueskyBot({
  config,
  room,
  fetchImpl = fetch,
  now = () => Date.now(),
  logger = console,
  pollIntervalMs = 5000,
  blockRetryDelaysMs = [500, 1500],
} = {}) {
  const cfg = config?.blueskyBot || {};
  const service = String(cfg.service || 'https://bsky.social').replace(/\/+$/, '');
  const chainAllowed = config?.network === cfg.allowedChain;
  const active = Boolean(cfg.enabled && (cfg.dryRun || (cfg.identifier && cfg.appPassword)) && chainAllowed);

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
  let session = null;

  function secrets() {
    return [cfg.appPassword, session?.accessJwt, session?.refreshJwt];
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

  async function createSession() {
    const res = await fetchImpl(`${service}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: cfg.identifier,
        password: cfg.appPassword,
      }),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      logger?.warn?.(`[bluesky] createSession failed HTTP ${res.status}: ${sanitizeSecret(errBody, secrets())}`);
      return false;
    }
    const data = await res.json();
    if (!data?.did || !data?.accessJwt) return false;
    session = {
      did: data.did,
      handle: data.handle || cfg.identifier,
      accessJwt: data.accessJwt,
      refreshJwt: data.refreshJwt || '',
    };
    return true;
  }

  async function refreshSession() {
    if (!session?.refreshJwt) return createSession();
    const res = await fetchImpl(`${service}/xrpc/com.atproto.server.refreshSession`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.refreshJwt}` },
    });
    if (!res.ok) {
      return createSession();
    }
    const data = await res.json();
    if (!data?.accessJwt) return createSession();
    session = {
      did: data.did || session.did,
      handle: data.handle || session.handle,
      accessJwt: data.accessJwt,
      refreshJwt: data.refreshJwt || session.refreshJwt,
    };
    return true;
  }

  async function sendPost(text, { retries = 0, tag = 'milestone' } = {}) {
    if (cfg.dryRun) {
      totalPosted += 1;
      logger?.info?.(`[bluesky] (dry-run ${tag}) ${text.replace(/\n/g, ' | ')}`);
      return { ok: true, dryRun: true };
    }
    if (!cfg.identifier || !cfg.appPassword) {
      logger?.warn?.(`[bluesky] ${tag} skipped: missing Bluesky credentials`);
      return { ok: false };
    }

    const maxAttempts = Math.max(1, 1 + retries);
    let refreshedOnAuth = false;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        if (!session?.accessJwt) {
          const ok = await createSession();
          if (!ok) return { ok: false };
        }
        const record = {
          $type: 'app.bsky.feed.post',
          text,
          langs: ['en'],
          facets: extractBlueskyFacets(text),
          createdAt: new Date(now()).toISOString(),
        };
        const res = await fetchImpl(`${service}/xrpc/com.atproto.repo.createRecord`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.accessJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repo: session.did,
            collection: 'app.bsky.feed.post',
            record,
          }),
        });
        if (res.ok) {
          totalPosted += 1;
          logger?.info?.(`[bluesky] posted ${tag} post (${text.length} chars)`);
          return { ok: true };
        }

        const errBody = await res.text().catch(() => '');
        const isExpired = (res.status === 400 || res.status === 401) && /ExpiredToken|InvalidToken|Unauthorized/i.test(errBody);
        if ((res.status === 401 || isExpired) && !refreshedOnAuth) {
          refreshedOnAuth = true;
          const ok = await refreshSession();
          if (ok) {
            attempt -= 1;
            continue;
          }
        }

        const transient = res.status >= 500 || res.status === 429;
        if (transient && attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[bluesky] ${tag} post failed HTTP ${res.status}: ${sanitizeSecret(errBody, secrets())}`);
        return { ok: false, status: res.status };
      } catch (err) {
        if (attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[bluesky] ${tag} post error: ${sanitizeSecret(err?.message, secrets())}`);
        return { ok: false, error: sanitizeSecret(err?.message, secrets()) };
      }
    }
    return { ok: false };
  }

  function enqueuePost(text, opts = {}) {
    const { onSuccess, ...sendOpts } = opts;
    postChain = postChain
      .then(async () => {
        const result = await sendPost(text, sendOpts);
        if (result?.ok) onSuccess?.(result);
        return result;
      })
      .catch((err) => {
        logger?.warn?.(`[bluesky] queue error: ${sanitizeSecret(err?.message, secrets())}`);
      });
    return postChain;
  }

  const onBlock = (record) => {
    if (!active || !record) return;
    const text = formatBlueskyBlockPost(record, { chain: config.network, siteUrl: cfg.siteUrl });
    enqueuePost(text, { retries: blockRetryDelaysMs.length, tag: 'block-found' });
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
    const text = formatBlueskyClosestHashPost(entry, { siteUrl: cfg.siteUrl });
    enqueuePost(text, { retries: 0, tag: 'closest-hash' });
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

    const text = formatBlueskyPeakHashratePost({
      kind,
      hashrate: best.hashrate,
      miners: best.participants ?? best.miners ?? 1,
      roomNumber: best.roomNumber ?? null,
      address: best.address ?? null,
      siteUrl: cfg.siteUrl,
      stratumHost: cfg.stratumHost,
      stratumPort: cfg.stratumPort || 3333,
    });
    enqueuePost(text, {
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
        service,
        identifier: cfg.identifier || null,
        did: cfg.did || session?.did || null,
        chain: config?.network || null,
        allowedChain: cfg.allowedChain || 'mainnet',
        totalPosted,
      };
    },
  };
}
