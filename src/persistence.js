/**
 * Lightweight atomic JSON-file persistence for non-sensitive site state
 * (Top-10 Closest Hashes leaderboard and Blocks Found history).
 * Zero runtime dependencies and zero PII.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { leadingZeroBits } from './bitcoin/header.js';

const HEX_64_RE = /^[0-9a-f]{64}$/;
const SATS_RE = /^\d+$/;
const MAX_LEADERBOARD = 10;
const MAX_BLOCKS_FOUND = 100;

function sanitizeLeaderboard(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const hash = typeof entry.hash === 'string' ? entry.hash.trim().toLowerCase() : '';
    if (!HEX_64_RE.test(hash) || seen.has(hash)) continue;
    seen.add(hash);

    const zeros = Number.isInteger(entry.zeros) && entry.zeros >= 0 && entry.zeros <= 256
      ? entry.zeros
      : leadingZeroBits(hash);
    const address = typeof entry.address === 'string' && entry.address.trim()
      ? entry.address.trim()
      : null;
    const hashrate = Number.isFinite(Number(entry.hashrate)) && Number(entry.hashrate) > 0
      ? Math.round(Number(entry.hashrate))
      : 0;
    const height = Number.isInteger(entry.height) && entry.height >= 0 ? entry.height : 0;
    const at = Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0;
    out.push({ hash, zeros, address, hashrate, height, at });
  }
  out.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.at - b.at));
  if (out.length > MAX_LEADERBOARD) out.length = MAX_LEADERBOARD;
  return out;
}

function sanitizeBlocksFound(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const hash = typeof entry.hash === 'string' ? entry.hash.trim().toLowerCase() : '';
    if (!HEX_64_RE.test(hash)) continue;
    const totalRaw = entry.totalSats !== undefined && entry.totalSats !== null ? String(entry.totalSats).trim() : '';
    const shareRaw = entry.shareSats !== undefined && entry.shareSats !== null ? String(entry.shareSats).trim() : '';
    const isSolo = Boolean(entry.solo);
    out.push({
      hash,
      height: Number.isInteger(entry.height) && entry.height >= 0 ? entry.height : 0,
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0,
      roundId: typeof entry.roundId === 'string' ? entry.roundId : null,
      roomNumber: isSolo ? null : (Number.isInteger(entry.roomNumber) && entry.roomNumber > 0 ? entry.roomNumber : 1),
      solo: isSolo,
      finder: typeof entry.finder === 'string' && entry.finder.trim() ? entry.finder.trim() : null,
      result: typeof entry.result === 'string' ? entry.result : 'accepted',
      participants: Number.isInteger(entry.participants) && entry.participants >= 0 ? entry.participants : 0,
      totalSats: SATS_RE.test(totalRaw) ? totalRaw : '0',
      shareSats: SATS_RE.test(shareRaw) ? shareRaw : '0',
      payouts: Array.isArray(entry.payouts) ? entry.payouts : [],
    });
    if (out.length >= MAX_BLOCKS_FOUND) break;
  }
  return out;
}

function sanitizeRecords(raw) {
  const cleanRate = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
  if (!raw || typeof raw !== 'object') return { peakGroupHashrate: 0, peakSoloHashrate: 0 };
  return {
    peakGroupHashrate: cleanRate(raw.peakGroupHashrate),
    peakSoloHashrate: cleanRate(raw.peakSoloHashrate),
  };
}

export function loadPersistedState(filePath, { network = null, logger = console } = {}) {
  const empty = { leaderboard: [], blocksFound: [], blocksFoundTotal: 0, blocksEarnedSats: '0', records: { peakGroupHashrate: 0, peakSoloHashrate: 0 } };
  if (!filePath || !existsSync(filePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return empty;
    if (parsed.network && network && parsed.network !== network) {
      logger?.warn?.(`[persistence] ignoring ${filePath}: network "${parsed.network}" does not match "${network}"`);
      return empty;
    }
    const leaderboard = sanitizeLeaderboard(parsed.leaderboard);
    const blocksFound = sanitizeBlocksFound(parsed.blocksFound);
    const blocksFoundTotal = Number.isInteger(parsed.blocksFoundTotal) && parsed.blocksFoundTotal >= blocksFound.length
      ? parsed.blocksFoundTotal
      : blocksFound.length;
    const sumSats = blocksFound.reduce((acc, b) => acc + BigInt(b.totalSats), 0n);
    const rawEarned = typeof parsed.blocksEarnedSats === 'string' ? parsed.blocksEarnedSats.trim() : '';
    const blocksEarnedSats = SATS_RE.test(rawEarned) && BigInt(rawEarned) >= sumSats
      ? rawEarned
      : sumSats.toString();
    const records = sanitizeRecords(parsed.records);
    return { leaderboard, blocksFound, blocksFoundTotal, blocksEarnedSats, records };
  } catch (err) {
    logger?.warn?.(`[persistence] failed to load ${filePath}: ${err.message}`);
    return empty;
  }
}

export function savePersistedState(
  filePath,
  { network, updatedAt, leaderboard, blocksFound, blocksFoundTotal, blocksEarnedSats, records },
  { logger = console } = {},
) {
  if (!filePath) return false;
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const list = Array.isArray(blocksFound) ? blocksFound : [];
    const sumSats = list.reduce((acc, b) => acc + BigInt(b?.totalSats || 0), 0n);
    const payload = {
      version: 1,
      network,
      updatedAt,
      leaderboard,
      blocksFound: list,
      blocksFoundTotal: Number.isInteger(blocksFoundTotal) && blocksFoundTotal >= list.length
        ? blocksFoundTotal
        : list.length,
      blocksEarnedSats: blocksEarnedSats !== undefined && blocksEarnedSats !== null && SATS_RE.test(String(blocksEarnedSats))
        ? String(blocksEarnedSats)
        : sumSats.toString(),
      records: sanitizeRecords(records),
    };
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* best-effort cleanup */ }
    logger?.warn?.(`[persistence] failed to save ${filePath}: ${err.message}`);
    return false;
  }
}

/**
 * Atomically persist a winning serialized block hex to `<stateDir>/winning-blocks/`
 * before calling `submitblock`, so transient RPC errors can never lose a valid block.
 */
export function saveWinningBlockHex(stateFile, { height, hash, blockHex }, { logger = console } = {}) {
  if (!stateFile || !blockHex || !hash) return null;
  const dir = join(dirname(stateFile), 'winning-blocks');
  const safeHash = String(hash).replace(/[^0-9a-f]/gi, '').slice(0, 64) || 'unknown';
  const safeHeight = Number.isInteger(height) ? height : 0;
  const filePath = join(dir, `${safeHeight}-${safeHash}.hex`);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, `${blockHex}\n`, 'utf8');
    renameSync(tmpPath, filePath);
    logger?.info?.(`[persistence] backed up winning block hex -> ${filePath}`);
    return filePath;
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch { /* best-effort cleanup */ }
    logger?.warn?.(`[persistence] failed to back up winning block ${filePath}: ${err.message}`);
    return null;
  }
}
