/**
 * Room / round lifecycle with continuous countdown & auto-assigned multi-rooms.
 *
 *   nextRoundAt (countdown always running)
 *     - Users enter their BTC address & join before 00:00.
 *     - Each join is auto-assigned to the first waiting room with < ROOM_CAPACITY
 *       participants (creating Room #2, #3, ... automatically once full).
 *     - When the countdown reaches 00:00:
 *         - All non-empty waiting rooms lock simultaneously into 10-minute mining
 *           rounds, each with its own 1/(N+1) coinbase payout transaction.
 *         - Next countdown advances to the end of the 10-minute round so new
 *           arrivals join waiting rooms for the upcoming round.
 *         - If no waiting rooms exist when idle, the countdown rolls forward.
 */
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { decodeAddress, AddressError } from '../shared/address.js';
import { createJob } from './bitcoin/job.js';
import { computeSplit } from './bitcoin/split.js';
import { bitsToTarget, targetToDifficulty, leadingZeroBits } from './bitcoin/header.js';
import { internalToHex } from './bitcoin/bytes.js';
import { decodeRawTransaction, encodeScriptPubKey } from './bitcoin/tx.js';
import { loadPersistedState, savePersistedState, saveWinningBlockHex } from './persistence.js';

export class JoinError extends Error {
  constructor(message, code = 'invalid') { super(message); this.code = code; }
}

const HASHRATE_WINDOW_MS = 30_000;
const CLIENT_RATE_TTL_MS = 12_000;
const MAX_HASHES_PER_REPORT = 5e10; // sanity cap; reports are unverified & display-only
const MAX_CLIENT_RATE_HPS = 1e16;   // 10 PH/s sanity cap (covers multi-ASIC setups)
export const ASIC_HASHRATE_THRESHOLD = 1_000_000_000; // >= 1 GH/s flags participant as ASIC
const FALLBACK_MAINNET_DIFFICULTY = 134_676_186_573_114;
const MAX_BLOCKS_FOUND = 100;
const MAX_RECENT_JOBS = 128;
const DEFAULT_SUBMIT_RETRY_DELAYS_MS = [150, 500, 1500];
const SOLO_IDLE_TTL_MS = 90_000;
const MAX_SOLO_ROOMS = 500;

export class RoomManager extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.config  from loadConfig()
   * @param {object} deps.rpc     createRpcClient() or createMockRpc()
   * @param {() => number} [deps.now]
   * @param {object} [deps.logger]
   * @param {number[]} [deps.submitRetryDelaysMs]
   */
  constructor({ config, rpc, now = () => Date.now(), logger = console, submitRetryDelaysMs = DEFAULT_SUBMIT_RETRY_DELAYS_MS }) {
    super();
    this.config = config;
    this.rpc = rpc;
    this.now = now;
    this.log = logger;
    this.submitRetryDelaysMs = Array.isArray(submitRetryDelaysMs) ? submitRetryDelaysMs : DEFAULT_SUBMIT_RETRY_DELAYS_MS;
    this.roundCounter = 0;
    this.activeRooms = [];      // locked mining rooms
    this.waitingRooms = [];     // upcoming-round waiting rooms (<= capacity each)
    this.soloRooms = new Map(); // address -> instant 100% solo mining room
    this.soloCounter = 0;
    this.nextRoundAt = this.now() + config.lobbySeconds * 1000;
    this.template = null;       // latest template (for display while idle)
    this.templateProposalVerified = null;
    this.tip = null;
    this.tipUpdatedAt = null;
    this.node = {
      ok: false, error: null, chain: config.network,
      ibd: false, progress: null, blocks: null, headers: null, chainMismatch: null, checkedInfo: false,
    };
    this.history = [];          // last few finished rounds (summary only)
    const persisted = loadPersistedState(config.stateFile, { network: config.network, logger: this.log });
    this.blocksFound = persisted.blocksFound; // blocks found (persisted when stateFile is configured)
    this.blocksFoundTotal = persisted.blocksFoundTotal;
    this.blocksEarnedSats = BigInt(persisted.blocksEarnedSats || '0');
    this.leaderboard = persisted.leaderboard; // top-10 closest verified hashes site-wide (persisted)
    this.records = {
      peakGroupHashrate: persisted.records?.peakGroupHashrate || 0,
      peakSoloHashrate: persisted.records?.peakSoloHashrate || 0,
    };
    this.hashSamples = [];      // [{t, n}] room-wide reported hashes
    this.mainnetDifficulty = null;
    this.utxoCache = new Map();
    this.recentJobs = new Map();
    this.submittingHashes = new Set();
    this.stratumProvider = null;
    this.busy = false;
    this.timers = [];
  }

  setStratumProvider(fn) {
    this.stratumProvider = typeof fn === 'function' ? fn : null;
  }

  /** Backwards-compatible primary room view. */
  get round() {
    return this.activeRooms[0] || this.waitingRooms[0] || null;
  }

  /** Backwards-compatible queue view (waiting participants while mining). */
  get queue() {
    return this.waitingRooms.flatMap((r) => r.participants);
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    await this.pollTip();
    if (this.config.network !== 'mainnet' && !this.config.rpc.mock) {
      this.refreshMainnetDifficulty().catch(() => {});
      this.timers.push(setInterval(() => this.refreshMainnetDifficulty().catch(() => {}), 10 * 60_000));
    }
    this.timers.push(setInterval(() => this.pollTip().catch(() => {}), this.config.blockPollMs));
    this.timers.push(setInterval(() => this.tick().catch((e) => this.log.error('[room] tick', e)), 1000));
    for (const t of this.timers) t.unref?.();
  }

  async refreshMainnetDifficulty() {
    const res = await fetch('https://mempool.space/api/v1/blocks', { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return;
    const blocks = await res.json();
    const diff = Number(blocks?.[0]?.difficulty);
    if (Number.isFinite(diff) && diff > 0) {
      this.mainnetDifficulty = diff;
    }
  }

  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; }

  /** Poll bitcoind's best block; refresh the template when the tip moves. */
  async pollTip() {
    try {
      if ((!this.node.checkedInfo || this.node.ibd || !this.node.ok) && typeof this.rpc.getBlockchainInfo === 'function') {
        const info = await this.rpc.getBlockchainInfo();
        this.node.checkedInfo = true;
        this.node.ibd = Boolean(info.initialblockdownload);
        this.node.progress = typeof info.verificationprogress === 'number' ? info.verificationprogress : null;
        this.node.blocks = typeof info.blocks === 'number' ? info.blocks : null;
        this.node.headers = typeof info.headers === 'number' ? info.headers : null;
        const expected = this.config.network === 'mainnet' ? ['main']
          : this.config.network === 'testnet' ? ['test', 'testnet4']
          : [this.config.network];
        this.node.chainMismatch = info.chain && !expected.includes(info.chain)
          ? `Node is on "${info.chain}" but server is configured for "${this.config.network}"`
          : null;
        if (this.node.chainMismatch) {
          this.node.ok = false;
          this.node.error = this.node.chainMismatch;
          this.log.warn?.(`[room] ${this.node.chainMismatch}`);
          this.emit('change', { reason: 'chain-mismatch' });
          return;
        }
        if (this.node.ibd) {
          this.node.ok = true;
          this.node.error = null;
          this.emit('change', { reason: 'ibd-sync' });
          return;
        }
      }
      const tip = await this.rpc.getBestBlockHash();
      this.node.ok = true; this.node.error = null;
      if (tip !== this.tip || !this.template) {
        const first = this.tip === null;
        const tipChanged = tip !== this.tip;
        this.tip = tip;
        if (tipChanged || this.tipUpdatedAt === null) {
          let updatedAt = this.now();
          if (first && typeof this.rpc.getBlockHeader === 'function') {
            try {
              const hdr = await this.rpc.getBlockHeader(tip);
              if (hdr && Number.isFinite(Number(hdr.time)) && Number(hdr.time) > 0) {
                updatedAt = Math.min(updatedAt, Number(hdr.time) * 1000);
              }
            } catch { /* fallback to now */ }
          }
          this.tipUpdatedAt = updatedAt;
        }
        await this.refreshTemplate(first ? 'startup' : 'new-network-block');
      }
    } catch (err) {
      this.node.ok = false; this.node.error = err.message;
      this.log.warn?.(`[room] node unreachable: ${err.message}`);
    }
  }

  async fetchTemplate() {
    const t = await this.rpc.getBlockTemplate();
    this.template = t;
    this.templateProposalVerified = null;
    return t;
  }

  /** Fetch a fresh template; rebuild jobs for all active and solo mining rooms. */
  async refreshTemplate(reason) {
    try {
      await this.fetchTemplate();
      for (const r of this.activeRooms) {
        this.buildJob(r, reason);
      }
      if (reason !== 'periodic-refresh') {
        for (const sr of this.soloRooms.values()) {
          this.buildJob(sr, reason);
        }
      }
      this.emit('change', { reason });
    } catch (err) {
      this.node.error = err.message;
      this.log.warn?.(`[room] getblocktemplate failed (${reason}): ${err.message}`);
    }
  }

  buildJob(r, reason) {
    r.jobSeq += 1;
    const job = createJob({
      id: `${r.id}-${r.jobSeq}`,
      template: this.template,
      participants: r.participants,
      tag: this.config.coinbaseTag,
      extranoncePrefix: randomBytes(4),
    });
    if (r.job) r.prevJob = r.job;
    r.job = job;
    this.recentJobs.set(job.id, { job, room: r, createdAt: this.now() });
    while (this.recentJobs.size > MAX_RECENT_JOBS) {
      const oldestKey = this.recentJobs.keys().next().value;
      this.recentJobs.delete(oldestKey);
    }
    r.lastTemplateAt = this.now();
    r.unitCounter = 0;
    r.solved = false;
    const roomLabel = r.solo ? 'SOLO' : `#${r.roomNumber}`;
    this.log.info?.(`[room] job ${job.id} room=${roomLabel} height=${job.height} N=${r.participants.length} txs=${job.txCount} weight=${job.weight}/${job.weightLimit} reason=${reason}`);
    this.emit('job', { jobId: job.id, roomId: r.id, reason });

    if (r.solo && this.templateProposalVerified !== null) {
      job.consensusVerified = this.templateProposalVerified;
      return;
    }

    if (!this.config.rpc.mock && typeof this.rpc.proposeBlock === 'function') {
      const tplRef = this.template;
      this.rpc.proposeBlock(job.proposalBlockHex(0)).then((res) => {
        const signetOk = this.config.network === 'signet' && res === 'bad-signet-blksig';
        const ok = res === null || res === undefined || signetOk;
        if (this.template === tplRef) this.templateProposalVerified = ok;
        if (r.job !== job) return;
        job.consensusVerified = ok;
        if (!job.consensusVerified) {
          this.log.warn?.(`[room] BIP23 proposal rejected for job ${job.id}: ${res}`);
        }
        this.emit('change', { reason: 'consensus-check' });
      }).catch((err) => {
        this.log.warn?.(`[room] BIP23 proposal check failed: ${err.message}`);
      });
    }
  }

  async tick() {
    if (this.busy) return;
    const now = this.now();
    this.pruneIdleSoloRooms(now);
    if (this.activeRooms.length > 0) {
      if (now >= this.activeRooms[0].endsAt) {
        await this.endRound('timer');
      } else if (
        this.config.templateRefreshSeconds > 0
        && this.activeRooms[0].lastTemplateAt
        && now - this.activeRooms[0].lastTemplateAt >= this.config.templateRefreshSeconds * 1000
      ) {
        await this.refreshTemplate('periodic-refresh');
      }
      return;
    }

    if (now >= this.nextRoundAt) {
      if (this.waitingRooms.length > 0 && !this.node.ibd) {
        await this.lockAndStart();
      } else {
        this.nextRoundAt = now + this.config.lobbySeconds * 1000;
        for (const wr of this.waitingRooms) wr.lobbyEndsAt = this.nextRoundAt;
        this.emit('change', { reason: 'countdown-roll' });
      }
    }
  }

  /** Lock all waiting rooms into concurrent 10-minute mining rooms. */
  async lockAndStart() {
    if (!this.waitingRooms.length) return;
    this.busy = true;
    try {
      if (!this.template) await this.fetchTemplate();
      this.roundCounter += 1;
      const startedAt = this.now();
      const endsAt = startedAt + this.config.roundSeconds * 1000;
      const toLock = this.waitingRooms;
      this.waitingRooms = [];
      this.activeRooms = toLock.map((wr) => ({
        id: `r${this.roundCounter}-${wr.roomNumber}-${randomBytes(2).toString('hex')}`,
        number: this.roundCounter,
        roomNumber: wr.roomNumber,
        phase: 'mining',
        createdAt: wr.createdAt,
        startedAt,
        endsAt,
        participants: wr.participants,
        job: null,
        prevJob: null,
        jobSeq: 0,
        lastTemplateAt: null,
        unitCounter: 0,
        solved: false,
        hashes: 0,
        hashSamples: [],
        clientRates: new Map(),
        usesClientRates: false,
        best: null,
        blocks: [],
      }));
      this.nextRoundAt = endsAt;
      for (const r of this.activeRooms) this.buildJob(r, 'round-start');
      this.emit('change', { reason: 'round-start' });
    } catch (err) {
      if (this.activeRooms.some((r) => r.endsAt <= this.now())) {
        this.activeRooms = [];
      }
      this.node.error = err.message;
      this.nextRoundAt = this.now() + 5000;
      for (const wr of this.waitingRooms) wr.lobbyEndsAt = this.nextRoundAt;
      this.log.warn?.(`[room] could not start round: ${err.message}`);
    } finally {
      this.busy = false;
    }
  }

  async endRound(reason) {
    const endedAt = this.now();
    for (const r of this.activeRooms) {
      this.history.unshift({
        id: r.id, number: r.number, roomNumber: r.roomNumber,
        startedAt: r.startedAt, endedAt, reason,
        participants: r.participants.length, hashes: r.hashes, blocks: r.blocks,
        bestZeros: r.best?.zeros ?? 0,
      });
    }
    this.history.length = Math.min(this.history.length, 10);

    if (this.waitingRooms.length > 0) {
      // Transition directly into the next round without clearing activeRooms mid-await
      await this.lockAndStart();
    } else {
      this.activeRooms = [];
      this.nextRoundAt = endedAt + this.config.lobbySeconds * 1000;
      this.emit('change', { reason: 'round-end' });
    }
  }

  // ------------------------------------------------------------------ joining

  /**
   * Validate BTC address and auto-assign into an open waiting room (up to ROOM_CAPACITY).
   */
  async join(address, ip = 'unknown') {
    let decoded;
    try { decoded = decodeAddress(address, this.config.network); }
    catch (e) { throw new JoinError(e instanceof AddressError ? e.message : 'Invalid address', 'invalid-address'); }

    const cap = this.config.roomCapacity;
    const inCurrentRound = this.activeRooms.some((ar) => ar.participants.some((p) => p.address === decoded.address));

    for (const wr of this.waitingRooms) {
      const idx = wr.participants.findIndex((p) => p.address === decoded.address);
      if (idx >= 0) {
        return {
          status: 'already',
          roomId: wr.id,
          roomNumber: wr.roomNumber,
          position: idx + 1,
          roomSize: wr.participants.length,
          capacity: cap,
          startsAt: this.nextRoundAt,
          inCurrentRound,
        };
      }
    }

    const totalIpJoins = this.waitingRooms.reduce((sum, wr) => sum + (wr.joinsByIp.get(ip) || 0), 0);
    if (totalIpJoins >= this.config.maxJoinsPerIpPerRound) {
      throw new JoinError('Too many addresses from your connection for one round', 'rate-limited');
    }

    let target = this.waitingRooms.find((wr) => wr.participants.length < cap);
    if (!target) {
      const roomNumber = this.waitingRooms.length + 1;
      target = {
        id: `w${this.roundCounter + 1}-${roomNumber}-${randomBytes(2).toString('hex')}`,
        number: this.roundCounter + 1,
        roomNumber,
        phase: 'lobby',
        createdAt: this.now(),
        lobbyEndsAt: this.nextRoundAt,
        participants: [],
        joinsByIp: new Map(),
      };
      this.waitingRooms.push(target);
    }

    target.participants.push({
      address: decoded.address,
      type: decoded.type,
      scriptPubKey: Buffer.from(decoded.scriptPubKey),
      joinedAt: this.now(),
      ip,
    });
    target.joinsByIp.set(ip, (target.joinsByIp.get(ip) || 0) + 1);

    this.emit('change', { reason: 'join', roomId: target.id });
    return {
      status: 'joined',
      roomId: target.id,
      roomNumber: target.roomNumber,
      position: target.participants.length,
      roomSize: target.participants.length,
      capacity: cap,
      startsAt: this.nextRoundAt,
      inCurrentRound,
    };
  }

  // ------------------------------------------------------------------ solo mode

  findSoloRoomForAddress(address) {
    if (!address) return null;
    return this.soloRooms.get(address) || null;
  }

  async startSolo(rawAddress, ip = 'unknown') {
    let decoded;
    try { decoded = decodeAddress(rawAddress, this.config.network); }
    catch (e) { throw new JoinError(e instanceof AddressError ? e.message : 'Invalid address', 'invalid-address'); }

    if (this.node.ibd) {
      throw new JoinError('Bitcoin node is still syncing initial blocks — try again once synced.', 'ibd');
    }
    if (!this.template) {
      try { await this.fetchTemplate(); }
      catch (err) { throw new JoinError(`Bitcoin node template unavailable: ${err.message}`, 'node-offline'); }
    }
    if (!this.template) {
      throw new JoinError('Bitcoin node template unavailable.', 'node-offline');
    }

    const now = this.now();
    const existing = this.soloRooms.get(decoded.address);
    if (existing) {
      existing.lastSeenAt = now;
      if (!existing.job) this.buildJob(existing, 'solo-resume');
      return {
        status: 'solo',
        roomId: existing.id,
        address: decoded.address,
        jobId: existing.job.id,
        startedAt: existing.startedAt,
      };
    }

    this.pruneIdleSoloRooms(now);
    if (this.soloRooms.size >= MAX_SOLO_ROOMS) {
      throw new JoinError('Solo capacity reached, try again shortly.', 'full');
    }

    const sr = {
      id: `solo-${++this.soloCounter}-${randomBytes(2).toString('hex')}`,
      number: 0,
      roomNumber: null,
      solo: true,
      phase: 'mining',
      createdAt: now,
      startedAt: now,
      endsAt: null,
      lastSeenAt: now,
      participants: [{
        address: decoded.address,
        type: decoded.type,
        scriptPubKey: Buffer.from(decoded.scriptPubKey),
        joinedAt: now,
        ip,
      }],
      job: null,
      prevJob: null,
      jobSeq: 0,
      lastTemplateAt: null,
      unitCounter: 0,
      hashes: 0,
      hashSamples: [],
      clientRates: new Map(),
      usesClientRates: true,
      best: null,
      blocks: [],
      solved: false,
    };

    this.soloRooms.set(decoded.address, sr);
    this.buildJob(sr, 'solo-start');
    this.emit('change', { reason: 'solo-start', roomId: sr.id });
    return {
      status: 'solo',
      roomId: sr.id,
      address: decoded.address,
      jobId: sr.job.id,
      startedAt: sr.startedAt,
    };
  }

  stopSolo({ roomId = null, address = null, clientId = null } = {}) {
    let target = null;
    if (address && this.soloRooms.has(address)) {
      target = this.soloRooms.get(address);
    } else if (roomId) {
      for (const sr of this.soloRooms.values()) {
        if (sr.id === roomId) { target = sr; break; }
      }
    }
    if (!target) return { ok: true, stopped: false };

    if (clientId) target.clientRates?.delete(clientId);
    const now = this.now();
    if (target.clientRates) {
      for (const [id, entry] of target.clientRates) {
        if (now - entry.at >= CLIENT_RATE_TTL_MS) target.clientRates.delete(id);
      }
    }
    const empty = !target.clientRates || target.clientRates.size === 0;
    if (empty) {
      this.soloRooms.delete(target.participants[0].address);
      this.emit('change', { reason: 'solo-stop', roomId: target.id });
    } else {
      this.emit('change', { reason: 'solo-client-stop', roomId: target.id });
    }
    return { ok: true, stopped: empty };
  }

  pruneIdleSoloRooms(now = this.now()) {
    let changed = false;
    for (const [addr, sr] of this.soloRooms) {
      if (sr.clientRates) {
        for (const [id, entry] of sr.clientRates) {
          if (now - entry.at >= CLIENT_RATE_TTL_MS) sr.clientRates.delete(id);
        }
      }
      if ((!sr.clientRates || sr.clientRates.size === 0) && (now - sr.lastSeenAt >= SOLO_IDLE_TTL_MS)) {
        this.soloRooms.delete(addr);
        changed = true;
      }
    }
    if (changed) this.emit('change', { reason: 'solo-prune' });
  }

  // ------------------------------------------------------------------ work + submissions

  findActiveRoom(roomId = null, jobId = null) {
    if (roomId) {
      const byId = this.activeRooms.find((r) => r.id === roomId);
      if (byId) return byId;
      for (const sr of this.soloRooms.values()) {
        if (sr.id === roomId) return sr;
      }
    }
    if (jobId) {
      const byJob = this.activeRooms.find((r) => r.job?.id === jobId);
      if (byJob) return byJob;
      for (const sr of this.soloRooms.values()) {
        if (sr.job?.id === jobId) return sr;
      }
    }
    return this.activeRooms[0] || null;
  }

  /** Hand out a distinct (extranonce, nonce-range) unit for an active or solo room. */
  getWork(roomId = null) {
    const r = this.findActiveRoom(roomId);
    if (!r || r.phase !== 'mining' || !r.job) return null;
    if (r.solo) r.lastSeenAt = this.now();
    const unitSize = this.config.workUnitSize;
    const unitsPerExtranonce = 2 ** 32 / unitSize;
    const u = r.unitCounter++;
    const extranonce = Math.floor(u / unitsPerExtranonce);
    const nonceStart = (u % unitsPerExtranonce) * unitSize;
    const cb = r.job.coinbaseFor(extranonce);
    return {
      roomId: r.id,
      roomNumber: r.roomNumber,
      jobId: r.job.id,
      extranonce,
      extranonceHex: r.job.extranonceHex(extranonce),
      nonceStart,
      nonceCount: unitSize,
      headerPrefix: r.job.headerPrefixHex(extranonce),
      target: r.job.targetHex,
      height: r.job.height,
      endsAt: r.endsAt,
      coinbaseTxid: cb.txid,
      merkleRoot: internalToHex(cb.merkleRoot),
      version: r.job.version,
      prevHash: r.job.prevHash,
      time: r.job.time,
      bits: r.job.bits,
      outputCount: r.job.outputCount,
      consensusVerified: r.job.consensusVerified,
    };
  }

  /**
   * Persist winning block hex to disk first, then submit to bitcoind with short
   * backoff retries on transient RPC transport errors.
   */
  async _submitBlockWithRetry({ blockHex, hash, height, label = 'room' }) {
    saveWinningBlockHex(this.config.stateFile, { height, hash, blockHex }, { logger: this.log });
    const delays = this.submitRetryDelaysMs;
    let lastErr;
    for (let attempt = 1; attempt <= 1 + delays.length; attempt++) {
      try {
        return await this.rpc.submitBlock(blockHex);
      } catch (err) {
        lastErr = err;
        this.log.error?.(`[${label}] submitblock RPC attempt #${attempt} failed: ${err.message}`);
        if (attempt <= delays.length) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt - 1]));
        }
      }
    }
    throw lastErr;
  }

  /** Verify a candidate nonce; submit to bitcoind if it meets the network target. */
  async submit({ jobId, extranonce, nonce, roomId = null, address = null, rate = null }) {
    const active = this.findActiveRoom(roomId, jobId);
    let r = active;
    let job = active?.job || null;
    let isCurrent = Boolean(active && job && jobId === job.id);

    if (!isCurrent) {
      const cached = this.recentJobs.get(jobId);
      if (cached) {
        if (this.tip && cached.job.prevHash !== this.tip) {
          return { accepted: false, reason: 'stale-job' };
        }
        r = cached.room;
        job = cached.job;
      } else if (!this.activeRooms.length) {
        return { accepted: false, reason: 'no-active-round' };
      } else {
        return { accepted: false, reason: 'stale-job' };
      }
    }

    if (!Number.isInteger(extranonce) || extranonce < 0 || extranonce > 0xffffffff) return { accepted: false, reason: 'bad-extranonce' };
    if (!Number.isInteger(nonce) || nonce < 0 || nonce > 0xffffffff) return { accepted: false, reason: 'bad-nonce' };
    if (isCurrent && extranonce > Math.ceil(r.unitCounter * this.config.workUnitSize / 2 ** 32) + 1) {
      return { accepted: false, reason: 'unassigned-extranonce' };
    }

    const { hash, valid, blockHex } = job.check(extranonce, nonce);
    if (!valid) return { accepted: false, reason: 'high-hash', hash };
    const verifiedAddr = this.resolveRoomAddress(r, address);
    const liveStatRate = verifiedAddr ? (this.participantStats(r).get(verifiedAddr)?.hashrate || 0) : 0;
    const achievedRate = (rate !== null && rate !== undefined && Number.isFinite(Number(rate)) && Number(rate) > 0)
      ? Math.min(Number(rate), MAX_CLIENT_RATE_HPS)
      : liveStatRate;
    this.recordLeaderboard({ hash, zeros: leadingZeroBits(hash), address: verifiedAddr, hashrate: achievedRate, height: job.height, at: this.now() });
    if ((isCurrent && r.solved) || this.submittingHashes.has(hash)) {
      return { accepted: false, reason: 'already-solved', hash };
    }
    if (isCurrent) r.solved = true;
    this.submittingHashes.add(hash);

    let result;
    try {
      result = await this._submitBlockWithRetry({ blockHex, hash, height: job.height, label: 'room' });
    } catch (err) {
      if (isCurrent) r.solved = false;
      this.log.error?.(`[room] submitblock RPC error: ${err.message}`);
      return { accepted: false, reason: 'rpc-error', detail: err.message, hash };
    } finally {
      this.submittingHashes.delete(hash);
    }
    const ok = result === null || result === undefined || result === 'duplicate' || result === 'inconclusive';
    if (ok) {
      const record = await this._finalizeFoundBlock({ room: r, job, hash, finder: verifiedAddr || null, result });
      return { accepted: true, hash, height: job.height, roomNumber: r.roomNumber, result: record.result };
    }
    if (isCurrent) r.solved = false;
    this.log.warn?.(`[room] submitblock rejected: ${result}`);
    return { accepted: false, reason: 'rejected', detail: result, hash };
  }

  async _finalizeFoundBlock({ room = null, job, hash, finder = null, result }) {
    const participants = room ? room.participants.length : job.split.participants;
    const isSolo = Boolean(room?.solo || (!room && job.split.participants === 1));
    const roomNumber = isSolo ? null : (room ? room.roomNumber : 1);
    const record = {
      hash,
      height: job.height,
      at: this.now(),
      roundId: room?.id || 'waiting-solo',
      roomNumber,
      solo: isSolo,
      finder: finder || null,
      result: result ?? 'accepted',
      participants,
      totalSats: job.split.totalSats.toString(),
      shareSats: job.split.shareSats.toString(),
      payouts: job.outputs.map((o) => ({ address: o.address, role: o.role, sats: o.value.toString() })),
    };
    if (room) room.blocks.push(record);
    this.blocksFoundTotal += 1;
    this.blocksEarnedSats += job.split.totalSats;
    this.blocksFound.unshift(record);
    this.blocksFound.length = Math.min(this.blocksFound.length, MAX_BLOCKS_FOUND);
    this.persistState();
    const roomTag = isSolo ? 'SOLO' : `room=#${roomNumber}`;
    this.log.info?.(`[room] BLOCK FOUND ${roomTag} height=${job.height} hash=${hash}`);
    this.emit('block', record);
    this.tip = hash;
    this.tipUpdatedAt = this.now();
    await this.refreshTemplate('block-found');
    return record;
  }

  findActiveRoomForAddress(address) {
    if (!address) return null;
    return this.activeRooms.find((r) => r.participants.some((p) => p.address === address)) || null;
  }

  createSoloJobForAddress(decodedAddress) {
    if (!this.template || !decodedAddress) return null;
    return createJob({
      id: `solo-${randomBytes(4).toString('hex')}`,
      template: this.template,
      participants: [decodedAddress],
      tag: this.config.coinbaseTag,
      extranoncePrefix: randomBytes(4),
    });
  }

  recordExternalShare({ room = null, job, hash, clientId, address, rate = 0, hashesDelta = 0, asic = false }) {
    if (!hash || !job) return;
    const now = this.now();
    const zeros = leadingZeroBits(hash);
    const cleanRate = Number.isFinite(Number(rate)) && Number(rate) > 0
      ? Math.min(Number(rate), MAX_CLIENT_RATE_HPS)
      : 0;
    const cleanAddr = typeof address === 'string' && address.trim() ? address.trim() : null;
    const verifiedAddr = room ? (this.resolveRoomAddress(room, cleanAddr) || cleanAddr) : cleanAddr;

    this.recordLeaderboard({ hash, zeros, address: verifiedAddr, hashrate: cleanRate, height: job.height, at: now });

    if (room && room.phase === 'mining') {
      const n = Math.max(0, Math.min(Number(hashesDelta) || 0, MAX_HASHES_PER_REPORT));
      if (n > 0) {
        room.hashes += n;
        this.hashSamples.push({ t: now, n });
        room.hashSamples.push({ t: now, n });
      }
      if (!room.best || hash < room.best.hash) room.best = { hash, zeros, at: now };
      if (clientId) {
        room.clientRates ||= new Map();
        room.usesClientRates = true;
        if (cleanRate > 0 || asic) {
          room.clientRates.set(clientId, {
            rate: cleanRate,
            address: verifiedAddr,
            asic: Boolean(asic),
            source: 'stratum',
            at: now,
          });
        } else {
          room.clientRates.delete(clientId);
        }
      }
    }
  }

  async submitStratumBlock({ room = null, job, hash, blockHex, finder = null, rate = 0 }) {
    if (!job || !blockHex) return { accepted: false, reason: 'bad-block' };
    this.recordLeaderboard({
      hash,
      zeros: leadingZeroBits(hash),
      address: finder || null,
      hashrate: rate,
      height: job.height,
      at: this.now(),
    });
    if (room?.solved || this.submittingHashes.has(hash)) return { accepted: false, reason: 'already-solved', hash };
    if (room) room.solved = true;
    this.submittingHashes.add(hash);

    let result;
    try {
      result = await this._submitBlockWithRetry({ blockHex, hash, height: job.height, label: 'stratum' });
    } catch (err) {
      if (room) room.solved = false;
      this.log.error?.(`[stratum] submitblock RPC error: ${err.message}`);
      return { accepted: false, reason: 'rpc-error', detail: err.message, hash };
    } finally {
      this.submittingHashes.delete(hash);
    }

    const ok = result === null || result === undefined || result === 'duplicate' || result === 'inconclusive';
    if (ok) {
      const record = await this._finalizeFoundBlock({ room, job, hash, finder, result });
      return { accepted: true, hash, height: job.height, roomNumber: record.roomNumber, result: record.result };
    }
    if (room) room.solved = false;
    this.log.warn?.(`[stratum] submitblock rejected: ${result}`);
    return { accepted: false, reason: 'rejected', detail: result, hash };
  }

  resolveRoomAddress(r, address) {
    if (typeof address === 'string') {
      const clean = address.trim();
      if (clean && r.participants.some((p) => p.address === clean)) return clean;
    }
    return r.participants.length === 1 ? r.participants[0].address : null;
  }

  persistState() {
    if (!this.config.stateFile) return;
    savePersistedState(this.config.stateFile, {
      network: this.config.network,
      updatedAt: this.now(),
      leaderboard: this.leaderboard,
      blocksFound: this.blocksFound,
      blocksFoundTotal: this.blocksFoundTotal,
      blocksEarnedSats: this.blocksEarnedSats.toString(),
      records: this.records,
    }, { logger: this.log });
  }

  updatePeakRecords({ peakGroupHashrate, peakSoloHashrate } = {}) {
    let changed = false;
    const g = Number(peakGroupHashrate);
    if (Number.isFinite(g) && g > this.records.peakGroupHashrate) {
      this.records.peakGroupHashrate = Math.round(g);
      changed = true;
    }
    const s = Number(peakSoloHashrate);
    if (Number.isFinite(s) && s > this.records.peakSoloHashrate) {
      this.records.peakSoloHashrate = Math.round(s);
      changed = true;
    }
    if (changed) this.persistState();
    return changed;
  }

  recordLeaderboard({ hash, zeros, address, hashrate = 0, height, at }) {
    if (this.leaderboard.some((e) => e.hash === hash)) return false;
    if (this.leaderboard.length >= 10 && hash >= this.leaderboard[9].hash) return false;
    const prevTopHash = this.leaderboard[0]?.hash || null;
    const cleanRate = Number.isFinite(Number(hashrate)) && Number(hashrate) > 0
      ? Math.round(Math.min(Number(hashrate), MAX_CLIENT_RATE_HPS))
      : 0;
    this.leaderboard.push({ hash, zeros, address: address || null, hashrate: cleanRate, height, at });
    this.leaderboard.sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : a.at - b.at));
    if (this.leaderboard.length > 10) this.leaderboard.length = 10;
    this.persistState();
    if (this.leaderboard[0]?.hash === hash && hash !== prevTopHash) {
      this.emit('closestHash', this.leaderboard[0]);
    }
    return true;
  }

  /**
   * Client hash-count report (display only, unverified) plus an optional best
   * candidate which IS verified server-side for the room "best hash" and Top-10 leaderboard.
   */
  reportProgress({ hashes, best, roomId = null, clientId = null, rate = null, address = null, asic = false }) {
    const r = this.findActiveRoom(roomId, best?.jobId);
    if (!r || r.phase !== 'mining') return { ok: false };
    const n = Math.max(0, Math.min(Number(hashes) || 0, MAX_HASHES_PER_REPORT));
    r.hashes += n;
    const now = this.now();
    if (r.solo) r.lastSeenAt = now;
    this.hashSamples.push({ t: now, n });
    r.hashSamples.push({ t: now, n });
    const verifiedAddr = this.resolveRoomAddress(r, address);
    if (typeof clientId === 'string' && clientId.length > 0 && clientId.length <= 64
        && rate !== null && rate !== undefined && Number.isFinite(Number(rate))) {
      r.clientRates ||= new Map();
      r.usesClientRates = true;
      const clamped = Math.max(0, Math.min(Number(rate), MAX_CLIENT_RATE_HPS));
      if (clamped > 0 || asic) {
        r.clientRates.set(clientId, {
          rate: clamped,
          address: verifiedAddr,
          asic: Boolean(asic),
          source: 'browser',
          at: now,
        });
      } else {
        r.clientRates.delete(clientId);
        if (r.solo) {
          for (const [id, entry] of r.clientRates) {
            if (now - entry.at >= CLIENT_RATE_TTL_MS) r.clientRates.delete(id);
          }
          if (r.clientRates.size === 0) {
            this.soloRooms.delete(r.participants[0].address);
            this.emit('change', { reason: 'solo-stop', roomId: r.id });
          }
        }
      }
    }
    let verifiedBest = null;
    const verifyJob = best?.jobId === r.job?.id ? r.job : (best?.jobId === r.prevJob?.id ? r.prevJob : null);
    if (best && verifyJob && Number.isInteger(best.extranonce) && Number.isInteger(best.nonce)
        && best.extranonce >= 0 && best.extranonce <= 0xffffffff && best.nonce >= 0 && best.nonce <= 0xffffffff) {
      const { hash } = verifyJob.check(best.extranonce, best.nonce);
      const zeros = leadingZeroBits(hash);
      verifiedBest = { hash, zeros };
      if (!r.best || hash < r.best.hash) r.best = { hash, zeros, at: now };
      const achievedRate = (rate !== null && rate !== undefined && Number.isFinite(Number(rate)) && Number(rate) > 0)
        ? Math.min(Number(rate), MAX_CLIENT_RATE_HPS)
        : (verifiedAddr ? (this.participantStats(r).get(verifiedAddr)?.hashrate || 0) : 0);
      this.recordLeaderboard({ hash, zeros, address: verifiedAddr, hashrate: achievedRate, height: verifyJob.height, at: now });
    }
    return { ok: true, verifiedBest };
  }

  hashrate() {
    const all = [...this.activeRooms, ...this.soloRooms.values()];
    if (all.some((r) => r.usesClientRates)) {
      return all.reduce((sum, r) => sum + this.roomHashrate(r), 0);
    }
    const cutoff = this.now() - HASHRATE_WINDOW_MS;
    this.hashSamples = this.hashSamples.filter((s) => s.t >= cutoff);
    return this.hashSamples.reduce((a, s) => a + s.n, 0) / (HASHRATE_WINDOW_MS / 1000);
  }

  roomHashrate(r) {
    const now = this.now();
    if (r.usesClientRates && r.clientRates) {
      for (const [id, entry] of r.clientRates) {
        if (now - entry.at >= CLIENT_RATE_TTL_MS) r.clientRates.delete(id);
      }
      let sum = 0;
      for (const entry of r.clientRates.values()) sum += entry.rate;
      return sum;
    }
    if (!r.hashSamples) return 0;
    const cutoff = now - HASHRATE_WINDOW_MS;
    r.hashSamples = r.hashSamples.filter((s) => s.t >= cutoff);
    return r.hashSamples.reduce((a, s) => a + s.n, 0) / (HASHRATE_WINDOW_MS / 1000);
  }

  // ------------------------------------------------------------------ public state

  participantStats(r) {
    const byAddress = new Map();
    if (!r.clientRates) return byAddress;
    const now = this.now();
    for (const [id, entry] of r.clientRates) {
      if (now - entry.at >= CLIENT_RATE_TTL_MS) {
        r.clientRates.delete(id);
        continue;
      }
      if (!entry.address) continue;
      const prev = byAddress.get(entry.address) || {
        hashrate: 0,
        browserRate: 0,
        stratumRate: 0,
        browserCount: 0,
        stratumCount: 0,
        asicFlag: false,
      };
      prev.hashrate += entry.rate;
      if (entry.source === 'stratum' || id.startsWith('stratum-')) {
        prev.stratumRate += entry.rate;
        prev.stratumCount += 1;
      } else {
        prev.browserRate += entry.rate;
        prev.browserCount += 1;
      }
      prev.asicFlag = prev.asicFlag || Boolean(entry.asic);
      byAddress.set(entry.address, prev);
    }
    return byAddress;
  }

  topHashrates(limit = 10) {
    const now = this.now();
    const byIndiv = new Map();
    for (const r of [...this.activeRooms, ...this.soloRooms.values()]) {
      if (!r.clientRates) continue;
      for (const [id, entry] of r.clientRates) {
        if (now - entry.at >= CLIENT_RATE_TTL_MS) {
          r.clientRates.delete(id);
          continue;
        }
        if (!entry.address || !(entry.rate > 0)) continue;
        const key = `${r.id}:${entry.address}`;
        const prev = byIndiv.get(key);
        if (!prev || entry.rate > prev.hashrate) {
          byIndiv.set(key, {
            address: entry.address,
            hashrate: entry.rate,
            asicFlag: Boolean(entry.asic) || Boolean(prev?.asicFlag),
            roomNumber: r.solo ? null : r.roomNumber,
            solo: Boolean(r.solo),
          });
        } else if (entry.asic) {
          prev.asicFlag = true;
        }
      }
    }
    return Array.from(byIndiv.values())
      .map((e) => ({
        address: e.address,
        hashrate: Math.round(e.hashrate),
        isAsic: Boolean(e.asicFlag) || e.hashrate >= ASIC_HASHRATE_THRESHOLD,
        roomNumber: e.roomNumber,
        solo: e.solo,
      }))
      .sort((a, b) => (b.hashrate - a.hashrate) || ((a.roomNumber ?? 9999) - (b.roomNumber ?? 9999)))
      .slice(0, limit);
  }

  topRoomHashrates(limit = 10) {
    const list = [];
    for (const r of this.activeRooms) {
      const rate = Math.round(this.roomHashrate(r));
      if (!(rate > 0)) continue;
      let hasAsic = false;
      if (r.clientRates) {
        for (const entry of r.clientRates.values()) {
          if (entry.asic || entry.rate >= ASIC_HASHRATE_THRESHOLD) {
            hasAsic = true;
            break;
          }
        }
      }
      list.push({
        roomId: r.id,
        roomNumber: r.roomNumber,
        hashrate: rate,
        participants: r.participants.length,
        capacity: this.config.roomCapacity,
        hasAsic,
      });
    }
    return list
      .sort((a, b) => (b.hashrate - a.hashrate) || (a.roomNumber - b.roomNumber))
      .slice(0, limit);
  }

  splitPreview(n) {
    if (!this.template || n < 1) return null;
    try {
      const s = computeSplit(this.template.coinbasevalue, n);
      return { participants: n, shares: s.shares, totalSats: s.totalSats.toString(), shareSats: s.shareSats.toString() };
    } catch { return null; }
  }

  /**
   * Inspect transactions inside the active room's candidate block (or current template
   * when idle), decoding outputs and resolving input FROM addresses via parent txs / gettxout.
   */
  async getBlockTransactions({ roomId = null, offset = 0, limit = 25 } = {}) {
    const r = this.findActiveRoom(roomId);
    const job = r?.job || null;
    const tpl = job?.template || this.template;
    if (!tpl) return null;

    const sourceTxs = job ? job.txs : (tpl.transactions || []);
    const totalCount = 1 + sourceTxs.length;
    const cleanLimit = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 25));
    const cleanOffset = Math.max(0, Math.min(totalCount, Number.isInteger(offset) ? offset : 0));

    const txById = new Map();
    for (const t of sourceTxs) {
      const id = t.txid || t.hash;
      if (id) txById.set(id, t);
    }
    const parentCache = new Map();
    const rpcBudget = { remaining: 60 };

    const cacheUtxo = (key, val) => {
      if (this.utxoCache.size >= 2000) {
        const oldest = this.utxoCache.keys().next().value;
        this.utxoCache.delete(oldest);
      }
      this.utxoCache.set(key, val);
    };

    const resolveInput = async (prevTxid, voutIdx) => {
      if (!prevTxid) return { prevTxid: null, vout: voutIdx, address: null, valueSats: null };
      const key = `${prevTxid}:${voutIdx}`;
      if (this.utxoCache.has(key)) {
        const cached = this.utxoCache.get(key);
        return { prevTxid, vout: voutIdx, ...cached };
      }
      if (txById.has(prevTxid)) {
        let parent = parentCache.get(prevTxid);
        if (!parent) {
          try {
            parent = decodeRawTransaction(txById.get(prevTxid).data, this.config.network);
          } catch {
            parent = { vout: [] };
          }
          parentCache.set(prevTxid, parent);
        }
        const out = parent.vout?.[voutIdx];
        if (out) {
          const resolved = { address: out.address || out.label || null, valueSats: out.valueSats };
          cacheUtxo(key, resolved);
          return { prevTxid, vout: voutIdx, ...resolved };
        }
      }
      if (typeof this.rpc.getTxOut === 'function' && rpcBudget.remaining > 0) {
        rpcBudget.remaining -= 1;
        try {
          const utxo = await this.rpc.getTxOut(prevTxid, voutIdx, false);
          if (utxo) {
            let addr = utxo.scriptPubKey?.address || null;
            if (!addr && utxo.scriptPubKey?.hex) {
              const enc = encodeScriptPubKey(Buffer.from(utxo.scriptPubKey.hex, 'hex'), this.config.network);
              addr = enc.address || enc.label || null;
            }
            const valueSats = typeof utxo.value === 'number' ? String(Math.round(utxo.value * 1e8)) : null;
            const resolved = { address: addr, valueSats };
            cacheUtxo(key, resolved);
            return { prevTxid, vout: voutIdx, ...resolved };
          }
        } catch { /* non-fatal: fall back to prevTxid:vout */ }
      }
      return { prevTxid, vout: voutIdx, address: null, valueSats: null };
    };

    const items = [];
    if (cleanOffset === 0) {
      let cbTxid = null;
      let cbOutputs;
      let cbTotalSats;
      if (job) {
        cbTxid = job.coinbaseFor(0).txid;
        cbTotalSats = job.split.totalSats.toString();
        cbOutputs = job.outputs.map((o, idx) => ({
          n: idx,
          address: o.address,
          valueSats: o.value.toString(),
          type: 'payout',
          label: null,
        }));
      } else {
        cbTotalSats = String(tpl.coinbasevalue);
        const w = this.waitingRooms[0];
        if (w && w.participants.length > 0) {
          const sp = computeSplit(tpl.coinbasevalue, w.participants.length);
          cbOutputs = w.participants.map((p, idx) => ({
            n: idx,
            address: p.address,
            valueSats: (idx < sp.remainderSats ? sp.shareSats + 1n : sp.shareSats).toString(),
            type: 'preview',
            label: null,
          }));
        } else {
          cbOutputs = [{
            n: 0,
            address: null,
            valueSats: cbTotalSats,
            type: 'preview',
            label: 'Awaiting room lock (100% split among joined miners)',
          }];
        }
      }
      items.push({
        index: 0,
        txid: cbTxid,
        isCoinbase: true,
        feeSats: '0',
        vsize: null,
        inputCount: 1,
        outputCount: cbOutputs.length,
        totalOutSats: cbTotalSats,
        inputs: [{ coinbase: true, address: null, label: 'Block Subsidy + Fees', valueSats: cbTotalSats }],
        outputs: cbOutputs,
      });
    }

    const memStart = cleanOffset === 0 ? 0 : cleanOffset - 1;
    const memCount = cleanOffset === 0 ? cleanLimit - 1 : cleanLimit;
    const slice = sourceTxs.slice(memStart, memStart + memCount);
    const MAX_INPUTS_SHOWN = 8;
    const MAX_OUTPUTS_SHOWN = 12;

    for (let i = 0; i < slice.length; i++) {
      const t = slice[i];
      const txid = t.txid || t.hash || null;
      const vsize = t.weight ? Math.ceil(t.weight / 4) : Math.ceil((t.data?.length || 0) / 2);
      try {
        const dec = decodeRawTransaction(t.data, this.config.network);
        const inputSlice = dec.vin.slice(0, MAX_INPUTS_SHOWN);
        const resolvedInputs = await Promise.all(inputSlice.map((inp) => resolveInput(inp.prevTxid, inp.vout)));
        items.push({
          index: 1 + memStart + i,
          txid,
          isCoinbase: false,
          feeSats: String(t.fee ?? 0),
          vsize,
          inputCount: dec.vin.length,
          outputCount: dec.vout.length,
          totalOutSats: dec.totalOutSats,
          inputs: resolvedInputs,
          outputs: dec.vout.slice(0, MAX_OUTPUTS_SHOWN),
        });
      } catch {
        items.push({
          index: 1 + memStart + i,
          txid,
          isCoinbase: false,
          feeSats: String(t.fee ?? 0),
          vsize,
          inputCount: 0,
          outputCount: 0,
          totalOutSats: '0',
          inputs: [],
          outputs: [],
        });
      }
    }

    const feesSats = String(job ? job.feesSats : sourceTxs.reduce((a, t) => a + BigInt(t.fee || 0), 0n));
    return {
      height: tpl.height,
      roomNumber: r?.roomNumber ?? null,
      solo: Boolean(r?.solo),
      jobId: job?.id ?? null,
      totalCount,
      offset: cleanOffset,
      limit: cleanLimit,
      hasMore: cleanOffset + items.length < totalCount,
      feesSats,
      txs: items,
    };
  }

  serializeRoom(r) {
    const n = r.participants.length;
    const liveHashrate = r.phase === 'mining' ? this.roomHashrate(r) : 0;
    const pStats = r.phase === 'mining' ? this.participantStats(r) : new Map();
    return {
      id: r.id,
      number: r.number,
      roomNumber: r.roomNumber,
      solo: Boolean(r.solo),
      phase: r.phase,
      lobbyEndsAt: r.lobbyEndsAt ?? null,
      startsAt: r.startsAt ?? this.nextRoundAt,
      startedAt: r.startedAt ?? null,
      endsAt: r.endsAt ?? null,
      participants: r.participants.map((p) => {
        const st = pStats.get(p.address);
        const rate = st?.hashrate ?? 0;
        return {
          address: p.address,
          type: p.type,
          hashrate: rate,
          browserRate: st?.browserRate ?? 0,
          stratumRate: st?.stratumRate ?? 0,
          browserCount: st?.browserCount ?? 0,
          stratumCount: st?.stratumCount ?? 0,
          isAsic: Boolean(st?.asicFlag) || rate >= ASIC_HASHRATE_THRESHOLD,
        };
      }),
      count: n,
      jobId: r.job?.id || null,
      lastTemplateAt: r.lastTemplateAt ?? null,
      previewHeaderPrefix: r.job ? r.job.headerPrefixHex(0) : null,
      previewCoinbaseTxid: r.job ? r.job.coinbaseFor(0).txid : null,
      previewOutputCount: r.job ? r.job.outputCount : null,
      consensusVerified: r.job?.consensusVerified ?? null,
      split: r.job
        ? { participants: n, shares: r.job.split.shares, totalSats: r.job.split.totalSats.toString(), shareSats: r.job.split.shareSats.toString(), locked: true }
        : (this.splitPreview(n) && { ...this.splitPreview(n), locked: false }),
      hashes: r.hashes ?? 0,
      hashrate: liveHashrate,
      best: r.best ?? null,
      blocks: r.blocks ?? [],
    };
  }

  publicState() {
    const primary = this.round;
    const t = primary?.job?.template || this.template;
    let network = null;
    if (t) {
      const target = t.target ? BigInt('0x' + t.target) : bitsToTarget(t.bits);
      const txs = t.transactions || [];
      network = {
        height: t.height,
        tipUpdatedAt: this.tipUpdatedAt,
        version: t.version,
        prevHash: t.previousblockhash,
        bits: t.bits,
        time: primary?.job?.time ?? Math.max(t.curtime, t.mintime || 0),
        target: target.toString(16).padStart(64, '0'),
        difficulty: targetToDifficulty(target),
        mainnetDifficulty: this.config.network === 'mainnet' ? targetToDifficulty(target) : (this.mainnetDifficulty || FALLBACK_MAINNET_DIFFICULTY),
        coinbaseValueSats: String(primary?.job ? primary.job.split.totalSats : t.coinbasevalue),
        feesSats: String(primary?.job ? primary.job.feesSats : txs.reduce((a, tx) => a + BigInt(tx.fee || 0), 0n)),
        txCount: primary?.job?.txCount ?? (txs.length + 1),
        weight: primary?.job?.weight ?? null,
        weightLimit: t.weightlimit || 4000000,
        consensusVerified: primary?.job?.consensusVerified ?? this.templateProposalVerified ?? null,
      };
    }

    const activeRooms = this.activeRooms.map((r) => this.serializeRoom(r));
    const waitingRooms = this.waitingRooms.map((r) => this.serializeRoom(r));
    const soloRooms = Array.from(this.soloRooms.values()).map((r) => this.serializeRoom(r));
    const queuedParticipants = waitingRooms.flatMap((r) => r.participants);

    return {
      serverTime: this.now(),
      nextRoundAt: this.nextRoundAt,
      roundNumber: this.roundCounter,
      chain: this.config.network,
      node: {
        ok: this.node.ok,
        error: this.node.error,
        ibd: this.node.ibd,
        progress: this.node.progress,
        blocks: this.node.blocks,
        headers: this.node.headers,
        chainMismatch: this.node.chainMismatch,
      },
      capacity: this.config.roomCapacity,
      roundSeconds: this.config.roundSeconds,
      lobbySeconds: this.config.lobbySeconds,
      templateRefreshSeconds: this.config.templateRefreshSeconds,
      maturityConfirmations: 100,
      network,
      activeRooms,
      waitingRooms,
      soloRooms,
      round: activeRooms[0] || waitingRooms[0] || null,
      queue: {
        count: queuedParticipants.length,
        participants: queuedParticipants,
        split: this.splitPreview(queuedParticipants.length),
      },
      siteStats: {
        miningRooms: activeRooms.length,
        soloMiners: soloRooms.length,
        miningUsers: activeRooms.reduce((sum, r) => sum + r.count, 0) + soloRooms.length,
        waitingRooms: waitingRooms.length,
        waitingUsers: queuedParticipants.length,
        hashrate: this.hashrate(),
        blocksFound: this.blocksFoundTotal,
        blocksEarnedSats: this.blocksEarnedSats.toString(),
      },
      hashrate: this.hashrate(),
      leaderboard: this.leaderboard,
      topHashrates: this.topHashrates(),
      topRoomHashrates: this.topRoomHashrates(),
      blocksFound: this.blocksFound,
      blocksFoundTotal: this.blocksFoundTotal,
      blocksEarnedSats: this.blocksEarnedSats.toString(),
      stratum: this.stratumProvider ? this.stratumProvider() : {
        enabled: false,
        port: this.config.stratum?.port || 0,
        publicHost: this.config.stratum?.publicHost || '',
        connectedMiners: 0,
      },
      history: this.history,
    };
  }
}
