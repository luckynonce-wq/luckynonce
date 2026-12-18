// SPDX-License-Identifier: MIT
/** Display formatting helpers. */

const SATS = 100_000_000;

export function btc(sats, digits = 8) {
  if (sats === null || sats === undefined) return '—';
  const n = Number(sats) / SATS;
  return `${n.toLocaleString(undefined, { minimumFractionDigits: Math.min(digits, 8), maximumFractionDigits: digits })} BTC`;
}

export function usd(sats, price) {
  if (!price || sats === null || sats === undefined) return '';
  const v = (Number(sats) / SATS) * price;
  return v.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: v < 1 ? 4 : 2 });
}

export function rate(hps) {
  const units = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
  let i = 0;
  let v = hps;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 2 : v < 100 && i > 0 ? 1 : 0)} ${units[i]}`;
}

export function count(n) {
  if (n < 1e6) return Math.round(n).toLocaleString();
  const units = ['', 'k', 'M', 'G', 'T', 'P'];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${v.toFixed(2)}${units[i]}`;
}

export function clock(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '--:--';
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/** Compact elapsed duration for ticking age readouts (e.g. "18s ago", "4m 23s ago", "1h 04m 23s ago"). */
export function elapsed(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s ago`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s ago`;
  return `${s}s ago`;
}

/** Human duration for very long expected times. */
export function duration(seconds) {
  if (!Number.isFinite(seconds)) return '∞';
  const table = [
    [60, 'seconds', 1], [3600, 'minutes', 60], [86400, 'hours', 3600],
    [86400 * 365.25, 'days', 86400], [Infinity, 'years', 86400 * 365.25],
  ];
  for (const [limit, label, div] of table) {
    if (seconds < limit) {
      const v = seconds / div;
      return `${v < 10 ? v.toFixed(1) : formatBig(v)} ${label}`;
    }
  }
  return '∞';
}

function formatBig(v) {
  if (v < 1e6) return Math.round(v).toLocaleString();
  return v.toExponential(2).replace('e+', ' × 10^');
}

export function difficulty(d) {
  if (d < 1000) return d.toLocaleString(undefined, { maximumFractionDigits: 8 });
  return count(d);
}

export function shortAddr(a) {
  return a.length > 22 ? `${a.slice(0, 12)}…${a.slice(-8)}` : a;
}

const ODDS_SCALES = [
  [1e27, 'octillion'],
  [1e24, 'septillion'],
  [1e21, 'sextillion'],
  [1e18, 'quintillion'],
  [1e15, 'quadrillion'],
  [1e12, 'trillion'],
  [1e9, 'billion'],
  [1e6, 'million'],
];

export function odds(expectedHashesPerBlock, hashesInRound) {
  if (!Number.isFinite(expectedHashesPerBlock) || expectedHashesPerBlock <= 0 || !Number.isFinite(hashesInRound) || hashesInRound <= 0) {
    return '—';
  }
  const lambda = hashesInRound / expectedHashesPerBlock;
  if (lambda >= 1) {
    const pct = (1 - Math.exp(-lambda)) * 100;
    return pct >= 99.95 ? '>99.9%' : `${pct.toFixed(1)}%`;
  }
  const inv = 1 / lambda;
  if (inv < 1e6) return `1 in ${Math.max(1, Math.round(inv)).toLocaleString()}`;
  for (const [div, label] of ODDS_SCALES) {
    if (inv >= div) {
      const v = inv / div;
      const num = v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v).toLocaleString();
      return `1 in ${num} ${label}`;
    }
  }
  return `1 in ${inv.toExponential(1).replace('e+', '×10^')}`;
}

/**
 * Summarize blocks found by the user's address (solo or shared payouts) and/or their active room.
 * Deduplicates blocks present in both site-wide `blocksFound` and `roomBlocks`.
 */
export function summarizeUserBlocks({ blocksFound = [], roomBlocks = [], address = '' } = {}) {
  const addr = String(address || '').trim();
  const seen = new Set();
  const matched = [];
  let latestKey = null;
  const addIfNew = (b) => {
    if (!b || typeof b !== 'object') return;
    const key = b.hash || `${b.height ?? ''}:${b.at ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    matched.push(b);
    if (latestKey === null) latestKey = key;
  };

  if (addr) {
    for (const b of blocksFound || []) {
      const isFinder = b?.finder === addr;
      const inPayouts = Array.isArray(b?.payouts) && b.payouts.some((p) => p?.address === addr);
      if (isFinder || inPayouts) addIfNew(b);
    }
  }
  const rBlocks = roomBlocks || [];
  for (let i = rBlocks.length - 1; i >= 0; i--) addIfNew(rBlocks[i]);

  let directCount = 0;
  let earnedSats = 0n;
  for (const b of matched) {
    if (addr && b.finder === addr) directCount += 1;
    const myPayouts = addr && Array.isArray(b.payouts)
      ? b.payouts.filter((p) => p?.address === addr)
      : [];
    if (myPayouts.length > 0) {
      for (const p of myPayouts) earnedSats += BigInt(p.sats || 0);
    } else if (addr && b.finder === addr) {
      earnedSats += BigInt(b.shareSats || b.totalSats || 0);
    } else {
      earnedSats += BigInt(b.totalSats || b.shareSats || 0);
    }
  }

  return {
    count: matched.length,
    directCount,
    roomCount: rBlocks.length,
    earnedSats: earnedSats.toString(),
    hasAddress: Boolean(addr),
    latestKey,
  };
}
