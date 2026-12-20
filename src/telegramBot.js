// SPDX-License-Identifier: MIT
/**
 * Zero-dependency Telegram channel milestone bot (Telegram Bot API `sendMessage`).
 *
 * Posts HTML-formatted alerts to a Telegram channel on:
 *   1. Winning Bitcoin blocks (immediate, bypasses daily non-block cap, link preview on)
 *   2. New all-time #1 closest hash (debounced & floored by minClosestBits)
 *   3. New sustained all-time peak Group and Solo hashrates
 *
 * Security: never logs `botToken` or the full Telegram API request URL.
 */

const DAY_MS = 24 * 60 * 60_000;
const RATE_UNITS = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

function sanitizeErrorText(text, token) {
  let out = String(text || '');
  if (token) out = out.replaceAll(token, '[REDACTED]');
  return out.slice(0, 200);
}

export function formatTelegramBlockMessage(record, { chain = 'mainnet', siteUrl = 'https://luckynonce.com' } = {}) {
  const height = record?.height ? `#${Number(record.height).toLocaleString('en-US')}` : 'New';
  const total = formatBtc(record?.totalSats || record?.shareSats);
  const splitDesc = record?.solo
    ? '100% solo payout'
    : `split 1/${Math.max(1, record?.participants || 1)} in Room #${record?.roomNumber || 1}`;
  const hashShort = record?.hash ? `${record.hash.slice(0, 20)}…` : '';
  const url = blockExplorerUrl(chain, record?.hash);

  const lines = [
    `<b>BLOCK FOUND on LuckyNonce!</b> ${escapeHtml(height)}`,
    `Reward: <b>${escapeHtml(total)}</b> (${escapeHtml(splitDesc)} · 0% fee)`,
  ];
  if (record?.finder) {
    lines.push(`Finder: <code>${escapeHtml(shortAddr(record.finder))}</code>`);
  }
  if (hashShort) {
    lines.push(`Hash: <code>${escapeHtml(hashShort)}</code>`);
  }
  lines.push(escapeHtml(url || siteUrl));
  return lines.join('\n');
}

export function formatTelegramClosestHashMessage(entry, { siteUrl = 'https://luckynonce.com' } = {}) {
  const zeros = Number(entry?.zeros || 0);
  const height = entry?.height ? ` on block #${Number(entry.height).toLocaleString('en-US')}` : '';
  const miner = entry?.address ? shortAddr(entry.address) : 'miner';
  const rate = entry?.hashrate > 0 ? ` (${formatRate(entry.hashrate)})` : '';
  const hashShort = entry?.hash ? `${entry.hash.slice(0, 20)}…` : '';

  const lines = [
    `<b>New #1 Closest Hash on LuckyNonce:</b> ${zeros} leading zero bits${escapeHtml(height)}!`,
  ];
  if (hashShort) lines.push(`<code>${escapeHtml(hashShort)}</code>`);
  lines.push(`Miner: <code>${escapeHtml(miner)}</code>${escapeHtml(rate)}`);
  lines.push(escapeHtml(siteUrl));
  return lines.join('\n');
}

export function formatTelegramPeakHashrateMessage({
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
    const who = address ? ` by <code>${escapeHtml(shortAddr(address))}</code>` : '';
    return [
      `<b>New Solo Hashrate Record on LuckyNonce:</b> ${escapeHtml(rate)}${who}!`,
      `Mine 100% solo in your browser or point an ASIC at <code>stratum+tcp://${escapeHtml(stratumHost)}:${escapeHtml(stratumPort)}</code>`,
      escapeHtml(siteUrl),
    ].join('\n');
  }
  const roomTag = roomNumber ? `Room #${roomNumber} · ` : '';
  const minerLabel = `${miners} ${miners === 1 ? 'miner' : 'miners'}`;
  return [
    `<b>New Group Hashrate Record on LuckyNonce:</b> ${escapeHtml(rate)} (${escapeHtml(roomTag)}${escapeHtml(minerLabel)})!`,
    '0% fee · 100% split on-chain among up to 15 miners',
    escapeHtml(siteUrl),
  ].join('\n');
}

export function createTelegramBot({
  config,
  room,
  fetchImpl = fetch,
  now = () => Date.now(),
  logger = console,
  pollIntervalMs = 5000,
  blockRetryDelaysMs = [500, 1500],
} = {}) {
  const tgCfg = config?.telegramBot || {};
  const chainAllowed = config?.network === tgCfg.allowedChain;
  const active = Boolean(tgCfg.enabled && (tgCfg.dryRun || (tgCfg.botToken && tgCfg.chatId)) && chainAllowed);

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
    return nonBlockPostTimes.length < (tgCfg.maxDailyPosts || 10);
  }

  async function sendMessage(text, { retries = 0, tag = 'milestone', disablePreview = true } = {}) {
    if (tgCfg.dryRun) {
      totalPosted += 1;
      logger?.info?.(`[telegram] (dry-run ${tag}) ${text.replace(/\n/g, ' | ')}`);
      return { ok: true, dryRun: true };
    }
    if (!tgCfg.botToken || !tgCfg.chatId) {
      logger?.warn?.(`[telegram] ${tag} skipped: missing Telegram credentials`);
      return { ok: false };
    }

    const endpoint = `https://api.telegram.org/bot${tgCfg.botToken}/sendMessage`;
    const maxAttempts = Math.max(1, 1 + retries);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: tgCfg.chatId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: Boolean(disablePreview),
          }),
        });

        let data = null;
        let rawBody = '';
        try {
          rawBody = await res.text();
          data = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          data = null;
        }

        if (res.ok && (!data || data.ok !== false)) {
          totalPosted += 1;
          logger?.info?.(`[telegram] posted ${tag} message (${text.length} chars)`);
          return { ok: true };
        }

        const desc = sanitizeErrorText(data?.description || rawBody || '', tgCfg.botToken);
        const transient = res.status >= 500 || res.status === 429;
        if (transient && attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[telegram] ${tag} post failed HTTP ${res.status}${desc ? `: ${desc}` : ''}`);
        return { ok: false, status: res.status };
      } catch (err) {
        if (attempt < retries) {
          const delay = blockRetryDelaysMs[attempt] ?? 1000;
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        logger?.warn?.(`[telegram] ${tag} post error: ${sanitizeErrorText(err?.message, tgCfg.botToken)}`);
        return { ok: false, error: sanitizeErrorText(err?.message, tgCfg.botToken) };
      }
    }
    return { ok: false };
  }

  function enqueuePost(text, opts = {}) {
    const { onSuccess, ...sendOpts } = opts;
    postChain = postChain
      .then(async () => {
        const result = await sendMessage(text, sendOpts);
        if (result?.ok) onSuccess?.(result);
        return result;
      })
      .catch((err) => {
        logger?.warn?.(`[telegram] queue error: ${sanitizeErrorText(err?.message, tgCfg.botToken)}`);
      });
    return postChain;
  }

  const onBlock = (record) => {
    if (!active || !record) return;
    const text = formatTelegramBlockMessage(record, { chain: config.network, siteUrl: tgCfg.siteUrl });
    enqueuePost(text, { retries: blockRetryDelaysMs.length, tag: 'block-found', disablePreview: false });
  };

  function flushClosest() {
    closestTimer = null;
    const entry = pendingClosest;
    pendingClosest = null;
    if (!active || !entry) return;
    const t = now();
    if (!canPostNonBlock(t)) return;
    if (lastClosestAt > 0 && (t - lastClosestAt) < tgCfg.closestCooldownMs) return;
    lastClosestAt = t;
    nonBlockPostTimes.push(t);
    const text = formatTelegramClosestHashMessage(entry, { siteUrl: tgCfg.siteUrl });
    enqueuePost(text, { retries: 0, tag: 'closest-hash', disablePreview: true });
  }

  const onClosestHash = (entry) => {
    if (!active || !entry) return;
    const zeros = Number(entry.zeros || 0);
    if (zeros < (tgCfg.minClosestBits || 32)) return;
    if (!pendingClosest || entry.hash < pendingClosest.hash) {
      pendingClosest = entry;
    }
    if (tgCfg.closestDebounceMs <= 0) {
      flushClosest();
      return;
    }
    if (!closestTimer) {
      closestTimer = setTimeout(flushClosest, tgCfg.closestDebounceMs);
      closestTimer.unref?.();
    }
  };

  function evaluatePeakTrack(kind, candidate, persistedPeak, t) {
    const rate = Number(candidate?.hashrate || 0);
    const minFloor = tgCfg.minHashrateHps || 100_000_000;
    const ratio = tgCfg.peakJumpRatio || 1.2;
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

    if ((t - sustain[kind].startedAt) < (tgCfg.sustainMs ?? 20_000)) return;
    if (lastPeakAt[kind] > 0 && (t - lastPeakAt[kind]) < (tgCfg.peakCooldownMs || 7_200_000)) return;
    if (!canPostNonBlock(t)) return;

    const best = sustain[kind].best;
    sustain[kind] = null;
    lastPeakAt[kind] = t;
    nonBlockPostTimes.push(t);

    const text = formatTelegramPeakHashrateMessage({
      kind,
      hashrate: best.hashrate,
      miners: best.participants ?? best.miners ?? 1,
      roomNumber: best.roomNumber ?? null,
      address: best.address ?? null,
      siteUrl: tgCfg.siteUrl,
      stratumHost: tgCfg.stratumHost,
      stratumPort: tgCfg.stratumPort || 3333,
    });
    enqueuePost(text, {
      retries: 0,
      tag: `peak-${kind}`,
      disablePreview: true,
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
        enabled: Boolean(tgCfg.enabled),
        active,
        dryRun: Boolean(tgCfg.dryRun),
        chatId: tgCfg.chatId || null,
        chain: config?.network || null,
        allowedChain: tgCfg.allowedChain || 'mainnet',
        totalPosted,
      };
    },
  };
}
