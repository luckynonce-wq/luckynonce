// SPDX-License-Identifier: MIT
/**
 * Zero-dependency Stratum v1 TCP mining server (`node:net`).
 * Allows desktop miners (cpuminer, cgminer) and hardware ASICs (Bitaxe,
 * Antminer, WhatsMiner, Avalon, Braiins OS, etc.) to mine directly in
 * LuckyNonce rooms using a Bitcoin payout address as the username.
 *
 * Supports:
 *   - mining.configure (BIP-310 AsicBoost version-rolling)
 *   - mining.subscribe (4-byte extranonce1, 4-byte extranonce2)
 *   - mining.authorize (address validation + automatic room join/auto-rejoin)
 *   - mining.suggest_difficulty & VarDiff (targeting ~1 share / 10s)
 *   - mining.submit (share verification, verified hashrate, submitblock on win)
 */
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { decodeAddress } from '../shared/address.js';
import { DIFF1_TARGET, targetToDifficulty } from './bitcoin/header.js';
import { VERSION_ROLLING_MASK } from './bitcoin/job.js';
import { ASIC_HASHRATE_THRESHOLD } from './roomManager.js';

const ASIC_UA_RE = /bitaxe|antminer|bmminer|cgminer|bfgminer|whatsminer|avalon|braiins|luxos|vnish|esp-miner|nerdaxe|goldshell|innosilicon/i;
const MAX_LINE_BYTES = 16_384;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const TARGET_SHARE_SECONDS = 5;
const VARDIFF_MIN_SHARES = 4;
const VARDIFF_MAX_SECONDS = 30;
const SHARE_WINDOW_MS = 180_000;
const MAX_DIFF_TARGET = (1n << 256n) - 1n;

export function computeWindowHashrate({ shareWindow, startedAt, now, windowMs = SHARE_WINDOW_MS }) {
  const cutoff = now - windowMs;
  let totalDiff = 0;
  let count = 0;
  for (const e of shareWindow || []) {
    if (e.t >= cutoff) {
      totalDiff += e.diff;
      count += 1;
    }
  }
  if (!count || !(totalDiff > 0)) return 0;
  const baseStart = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : cutoff;
  const windowStart = Math.max(baseStart, cutoff);
  const spanSec = Math.max(2, (now - windowStart) / 1000);
  return (totalDiff * (2 ** 32)) / spanSec;
}

export function diffToTarget(diff) {
  const safeDiff = Number.isFinite(diff) && diff > 0 ? diff : 1;
  let target;
  if (safeDiff < 1) {
    const invScaled = BigInt(Math.max(1, Math.round((1 / safeDiff) * 1024)));
    target = (DIFF1_TARGET * invScaled) / 1024n;
  } else {
    const SCALE = 65536;
    const scaled = BigInt(Math.max(1, Math.round(safeDiff * SCALE)));
    target = (DIFF1_TARGET * BigInt(SCALE)) / scaled;
  }
  if (target < 1n) return 1n;
  if (target > MAX_DIFF_TARGET) return MAX_DIFF_TARGET;
  return target;
}

function sendJsonLine(socket, msg) {
  if (!socket.destroyed && socket.writable) {
    socket.write(JSON.stringify(msg) + '\n');
  }
}

export function createStratumServer({ config, room, logger = console }) {
  const sCfg = config.stratum;
  const sessions = new Set();
  let sessionSeq = 0;
  let server = null;
  let rateTimer = null;

  const minDiff = config.network === 'mainnet' ? 0.01 : 1e-12;

  function effectiveStartDiff(job) {
    const base = Math.max(minDiff, Number(sCfg.startDiff) || 1);
    if (!job) return base;
    const netDiff = targetToDifficulty(job.target);
    if (Number.isFinite(netDiff) && netDiff > 0 && netDiff < base) {
      return Math.max(minDiff, netDiff);
    }
    return base;
  }

  function computeSessionRate(s, now = Date.now()) {
    const cutoff = now - SHARE_WINDOW_MS;
    s.shareWindow = s.shareWindow.filter((e) => e.t >= cutoff);
    return computeWindowHashrate({
      shareWindow: s.shareWindow,
      startedAt: s.miningStartedAt || s.connectedAt,
      now,
      windowMs: SHARE_WINDOW_MS,
    });
  }

  function notifyDifficulty(s, diff) {
    if (s.lastSentDiff === diff) return;
    s.lastSentDiff = diff;
    sendJsonLine(s.socket, { id: null, method: 'mining.set_difficulty', params: [diff] });
  }

  function syncJobDifficulties(s, nextDiff) {
    for (const entry of s.jobs.values()) {
      const netCap = entry?.job ? Math.max(minDiff, targetToDifficulty(entry.job.target)) : 1e12;
      const eff = Math.max(minDiff, Math.min(nextDiff, netCap));
      const prevFloor = Math.min(
        entry.prevDifficulty || entry.difficulty || eff,
        entry.difficulty || eff,
        eff,
      );
      entry.prevDifficulty = prevFloor;
      entry.difficulty = eff;
    }
  }

  function syncSessionPresence(s, now = Date.now()) {
    if (!s.authorized) return;
    const ar = s.solo
      ? room.findSoloRoomForAddress(s.address)
      : room.findActiveRoomForAddress(s.address);
    if (!ar || !ar.job) return;
    if (s.solo) ar.lastSeenAt = now;
    const rate = s.lastShareAt > 0 && (now - s.lastShareAt <= SHARE_WINDOW_MS)
      ? computeSessionRate(s, now)
      : 0;
    s.isAsic = s.isAsicUa || (s.shareWindow.length >= 4 && rate >= ASIC_HASHRATE_THRESHOLD);
    ar.clientRates ||= new Map();
    ar.usesClientRates = true;
    ar.clientRates.set(s.clientId, {
      rate,
      address: s.address,
      asic: s.isAsic,
      source: 'stratum',
      at: now,
    });
  }

  function pushWork(s, { cleanJobs = true } = {}) {
    if (!s.subscribed || !s.authorized || s.socket.destroyed) return;
    const activeRoom = s.solo
      ? room.findSoloRoomForAddress(s.address)
      : room.findActiveRoomForAddress(s.address);
    let job = activeRoom?.job || null;
    let roomObj = activeRoom || null;
    if (activeRoom) syncSessionPresence(s);

    if (!job && room.template && s.decodedAddress) {
      if (!s.soloJob || s.soloJob.template !== room.template) {
        s.soloJob = room.createSoloJobForAddress(s.decodedAddress);
      }
      job = s.soloJob;
      roomObj = null;
    }
    if (!job) return;
    if (!s.miningStartedAt) s.miningStartedAt = Date.now();

    const jobDiff = effectiveStartDiff(job);
    const sendDiff = activeRoom ? Math.max(minDiff, Math.min(s.difficulty, Math.max(minDiff, targetToDifficulty(job.target)))) : jobDiff;
    if (!s.difficultyInitialized) {
      s.difficulty = sendDiff;
      s.prevDifficulty = sendDiff;
      s.difficultyInitialized = true;
    }

    const activeDiff = Math.max(minDiff, Math.min(s.difficulty, Math.max(minDiff, targetToDifficulty(job.target))));
    notifyDifficulty(s, activeDiff);

    const sp = job.stratumParams();
    s.jobs.set(sp.jobId, {
      job,
      room: roomObj,
      difficulty: activeDiff,
      prevDifficulty: s.prevDifficulty,
      shares: new Set(),
    });
    while (s.jobs.size > 4) {
      const oldestKey = s.jobs.keys().next().value;
      s.jobs.delete(oldestKey);
    }

    sendJsonLine(s.socket, {
      id: null,
      method: 'mining.notify',
      params: [
        sp.jobId,
        sp.prevhash,
        sp.coinb1,
        sp.coinb2,
        sp.merkleBranch,
        sp.version,
        sp.nbits,
        sp.ntime,
        Boolean(cleanJobs),
      ],
    });
  }

  async function ensureSessionJoined(s) {
    if (!s.address) return;
    try {
      if (s.solo) await room.startSolo(s.address, s.ip);
      else await room.join(s.address, s.ip);
    } catch { /* full or rate-limited handled cleanly */ }
  }

  function maybeRetargetVarDiff(s, jobEntry, now) {
    s.sharesSinceRetarget += 1;
    const elapsedSec = (now - s.retargetAt) / 1000;
    if (s.sharesSinceRetarget < VARDIFF_MIN_SHARES && elapsedSec < VARDIFF_MAX_SECONDS) return;

    const avgSec = Math.max(0.25, elapsedSec / Math.max(1, s.sharesSinceRetarget));
    const ratio = Math.min(2.0, Math.max(0.5, TARGET_SHARE_SECONDS / avgSec));
    const netCap = jobEntry?.job ? Math.max(minDiff, targetToDifficulty(jobEntry.job.target)) : 1e12;
    const nextDiff = Math.min(netCap, Math.max(minDiff, s.difficulty * ratio));
    const rounded = nextDiff >= 1 ? Number(nextDiff.toFixed(2)) : Number(nextDiff.toPrecision(4));

    s.retargetAt = now;
    s.sharesSinceRetarget = 0;

    if (Math.abs(rounded - s.difficulty) / Math.max(minDiff, s.difficulty) >= 0.25) {
      s.prevDifficulty = s.difficulty;
      s.difficulty = rounded;
      syncJobDifficulties(s, rounded);
      notifyDifficulty(s, rounded);
    }
  }

  async function handleRequest(s, msg) {
    const id = msg.id ?? null;
    const method = msg.method;
    const params = Array.isArray(msg.params) ? msg.params : [];

    if (method === 'mining.configure') {
      const exts = Array.isArray(params[0]) ? params[0] : [];
      const extParams = (params[1] && typeof params[1] === 'object') ? params[1] : {};
      const out = {};
      if (exts.includes('version-rolling')) {
        const reqMaskHex = typeof extParams['version-rolling.mask'] === 'string'
          ? extParams['version-rolling.mask']
          : 'ffffffff';
        const reqMask = Number.parseInt(reqMaskHex, 16) >>> 0;
        const mask = (reqMask & VERSION_ROLLING_MASK) >>> 0;
        s.versionMask = mask;
        s.versionRolling = mask !== 0;
        out['version-rolling'] = s.versionRolling;
        out['version-rolling.mask'] = mask.toString(16).padStart(8, '0');
      }
      sendJsonLine(s.socket, { id, result: out, error: null });
      return;
    }

    if (method === 'mining.subscribe') {
      if (!s.extranonce1) {
        const seq = (++sessionSeq) >>> 0;
        s.extranonce1 = ((0x80000000 ^ seq) >>> 0).toString(16).padStart(8, '0');
      }
      s.userAgent = typeof params[0] === 'string' ? params[0].slice(0, 120) : '';
      s.isAsicUa = ASIC_UA_RE.test(s.userAgent);
      s.isAsic = s.isAsicUa;
      s.subscribed = true;
      const subId = `ln-${s.extranonce1}`;
      sendJsonLine(s.socket, {
        id,
        result: [[['mining.set_difficulty', subId], ['mining.notify', subId]], s.extranonce1, 4],
        error: null,
      });
      if (s.authorized) pushWork(s, { cleanJobs: true });
      return;
    }

    if (method === 'mining.authorize') {
      const workerName = String(params[0] || '');
      const parts = workerName.split('.');
      const rawAddr = parts[0].trim();
      const workerTag = parts.slice(1).join('.').trim().toLowerCase();
      let decoded;
      try {
        decoded = decodeAddress(rawAddr, config.network);
      } catch (err) {
        sendJsonLine(s.socket, { id, result: false, error: [20, err.message || 'Invalid Bitcoin payout address', null] });
        return;
      }
      s.address = decoded.address;
      s.decodedAddress = decoded;
      s.workerName = workerName.slice(0, 128);
      s.solo = workerTag === 'solo' || workerTag.startsWith('solo-') || workerTag.startsWith('solo_');
      try {
        if (s.solo) await room.startSolo(decoded.address, s.ip);
        else await room.join(decoded.address, s.ip);
      } catch (err) {
        if (!(s.solo && (err.code === 'ibd' || err.code === 'node-offline'))) {
          sendJsonLine(s.socket, { id, result: false, error: [20, err.message || 'Cannot join room', null] });
          return;
        }
      }
      s.authorized = true;
      logger.info?.(`[stratum] authorized ${s.workerName} ua="${s.userAgent || 'unknown'}" asic=${s.isAsic} solo=${s.solo}`);
      sendJsonLine(s.socket, { id, result: true, error: null });
      pushWork(s, { cleanJobs: true });
      return;
    }

    if (method === 'mining.extranonce.subscribe') {
      sendJsonLine(s.socket, { id, result: true, error: null });
      return;
    }

    if (method === 'mining.suggest_difficulty') {
      const suggested = Number(params[0]);
      if (Number.isFinite(suggested) && suggested > 0) {
        const clamped = Math.max(minDiff, Math.min(1e12, suggested));
        s.prevDifficulty = Math.min(s.difficulty, clamped);
        s.difficulty = clamped;
        s.difficultyInitialized = true;
        syncJobDifficulties(s, s.difficulty);
        notifyDifficulty(s, s.difficulty);
      }
      sendJsonLine(s.socket, { id, result: true, error: null });
      return;
    }

    if (method === 'mining.submit') {
      if (!s.authorized || !s.subscribed) {
        sendJsonLine(s.socket, { id, result: false, error: [24, 'Unauthorized worker', null] });
        return;
      }
      const [, jobId, extranonce2Hex, ntimeHex, nonceHex, versionBitsHex] = params;
      const entry = s.jobs.get(String(jobId || ''));
      if (!entry) {
        sendJsonLine(s.socket, { id, result: false, error: [21, 'Job not found (stale)', null] });
        return;
      }

      const shareKey = `${String(extranonce2Hex).toLowerCase()}:${String(ntimeHex).toLowerCase()}:${String(nonceHex).toLowerCase()}:${String(versionBitsHex || '').toLowerCase()}`;
      if (entry.shares.has(shareKey)) {
        sendJsonLine(s.socket, { id, result: false, error: [22, 'Duplicate share', null] });
        return;
      }

      const check = entry.job.checkStratum({
        extranonce1Hex: s.extranonce1,
        extranonce2Hex: String(extranonce2Hex || ''),
        ntimeHex: String(ntimeHex || ''),
        nonceHex: String(nonceHex || ''),
        versionBitsHex: versionBitsHex !== undefined && versionBitsHex !== null ? String(versionBitsHex) : null,
        versionMask: s.versionRolling ? s.versionMask : 0,
      });
      if (check.error) {
        sendJsonLine(s.socket, { id, result: false, error: [20, check.error, null] });
        return;
      }

      const hashVal = BigInt('0x' + check.hash);
      const acceptDiff = Math.min(entry.difficulty || s.difficulty, entry.prevDifficulty || entry.difficulty || s.difficulty);
      const shareTarget = diffToTarget(acceptDiff);
      if (!check.valid && hashVal > shareTarget) {
        sendJsonLine(s.socket, { id, result: false, error: [23, 'Low difficulty share', null] });
        return;
      }

      entry.shares.add(shareKey);
      const now = Date.now();
      const recordedDiff = hashVal <= diffToTarget(entry.difficulty || s.difficulty)
        ? (entry.difficulty || s.difficulty)
        : acceptDiff;
      s.shareWindow.push({ t: now, diff: recordedDiff });
      s.lastShareAt = now;

      const rate = computeSessionRate(s, now);
      s.lastRate = rate;
      s.isAsic = s.isAsicUa || (s.shareWindow.length >= 4 && rate >= ASIC_HASHRATE_THRESHOLD);

      const liveRoom = s.solo
        ? (room.findSoloRoomForAddress(s.address) || entry.room)
        : (room.findActiveRoomForAddress(s.address) || entry.room);
      room.recordExternalShare({
        room: liveRoom,
        job: entry.job,
        hash: check.hash,
        clientId: s.clientId,
        address: s.address,
        rate,
        hashesDelta: Math.round(recordedDiff * (2 ** 32)),
        asic: s.isAsic,
      });

      sendJsonLine(s.socket, { id, result: true, error: null });
      maybeRetargetVarDiff(s, entry, now);

      if (check.valid) {
        await room.submitStratumBlock({
          room: liveRoom,
          job: entry.job,
          hash: check.hash,
          blockHex: check.blockHex,
          finder: s.address,
          rate,
        });
      }
      return;
    }

    sendJsonLine(s.socket, { id, result: null, error: [20, `Unknown method ${method}`, null] });
  }

  function handleConnection(socket) {
    if (sessions.size >= sCfg.maxConnections) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    socket.setTimeout(IDLE_TIMEOUT_MS);

    const ip = socket.remoteAddress || 'unknown';
    const session = {
      id: `st-${randomBytes(4).toString('hex')}`,
      clientId: `stratum-${randomBytes(6).toString('hex')}`,
      socket,
      ip,
      connectedAt: Date.now(),
      miningStartedAt: 0,
      lastShareAt: 0,
      lastRate: 0,
      subscribed: false,
      authorized: false,
      extranonce1: null,
      userAgent: '',
      workerName: '',
      address: null,
      decodedAddress: null,
      solo: false,
      isAsicUa: false,
      isAsic: false,
      versionRolling: false,
      versionMask: 0,
      difficulty: Math.max(minDiff, Number(sCfg.startDiff) || 1),
      prevDifficulty: Math.max(minDiff, Number(sCfg.startDiff) || 1),
      difficultyInitialized: false,
      lastSentDiff: null,
      sharesSinceRetarget: 0,
      retargetAt: Date.now(),
      shareWindow: [],
      jobs: new Map(),
      soloJob: null,
    };
    sessions.add(session);

    let buffer = '';
    let chain = Promise.resolve();

    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES * 2 && !buffer.includes('\n')) {
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line || Buffer.byteLength(line) > MAX_LINE_BYTES) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          sendJsonLine(socket, { id: null, result: null, error: [20, 'Malformed JSON', null] });
          continue;
        }
        chain = chain.then(() => handleRequest(session, msg)).catch((err) => {
          logger.warn?.(`[stratum] session error: ${err.message}`);
        });
      }
    });

    const cleanup = () => {
      sessions.delete(session);
      if (session.solo && session.address) {
        room.stopSolo({ address: session.address, clientId: session.clientId });
      }
      for (const r of room.activeRooms || []) {
        r.clientRates?.delete(session.clientId);
      }
    };
    socket.on('timeout', () => { socket.destroy(); cleanup(); });
    socket.on('error', cleanup);
    socket.on('close', cleanup);
  }

  const onJob = ({ roomId }) => {
    for (const s of sessions) {
      if (!s.authorized) continue;
      const ar = s.solo
        ? room.findSoloRoomForAddress(s.address)
        : room.findActiveRoomForAddress(s.address);
      if (ar && ar.id === roomId) pushWork(s, { cleanJobs: true });
    }
  };

  const onChange = ({ reason }) => {
    if (reason === 'round-start' || reason === 'round-end' || reason === 'new-block' || reason === 'block-found' || reason === 'new-network-block') {
      for (const s of sessions) {
        if (!s.authorized) continue;
        if (s.solo) {
          if (reason === 'new-block' || reason === 'block-found' || reason === 'new-network-block') {
            ensureSessionJoined(s).catch(() => {});
            pushWork(s, { cleanJobs: true });
          }
          continue;
        }
        ensureSessionJoined(s).catch(() => {});
        if (reason === 'round-start' || reason === 'new-block' || reason === 'block-found' || reason === 'round-end') {
          pushWork(s, { cleanJobs: true });
        }
      }
    }
  };

  return {
    async start() {
      if (!sCfg.enabled) return null;
      server = net.createServer(handleConnection);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(sCfg.port, sCfg.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      room.on('job', onJob);
      room.on('change', onChange);
      rateTimer = setInterval(() => {
        const now = Date.now();
        for (const s of sessions) {
          syncSessionPresence(s, now);
        }
      }, 5000);
      rateTimer.unref?.();
      return this.address();
    },

    stop() {
      clearInterval(rateTimer);
      rateTimer = null;
      room.off?.('job', onJob);
      room.off?.('change', onChange);
      for (const s of sessions) s.socket.destroy();
      sessions.clear();
      server?.close();
      server = null;
    },

    address() {
      return server?.address() || null;
    },

    status() {
      const bound = server?.address();
      return {
        enabled: Boolean(server && bound),
        port: bound?.port || sCfg.port,
        publicHost: sCfg.publicHost,
        connectedMiners: Array.from(sessions).filter((s) => s.authorized).length,
      };
    },
  };
}
