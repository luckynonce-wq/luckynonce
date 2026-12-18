// SPDX-License-Identifier: MIT
/**
 * Miner: manages a pool of Web Workers, fetches work units from the server,
 * submits winning nonces, aggregates stats and reports progress.
 */
const TAB_CLIENT_ID_KEY = 'luckynonce.clientId.v1';

function stableTabClientId() {
  try {
    let id = sessionStorage.getItem(TAB_CLIENT_ID_KEY);
    if (id && id.length <= 64) return id;
    id = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
    sessionStorage.setItem(TAB_CLIENT_ID_KEY, id);
    return id;
  } catch {
    return globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
  }
}

export class Miner {
  /**
   * @param {object} cb
   * @param {(s:object)=>void} cb.onStats
   * @param {(r:object)=>void} cb.onSubmit   result of a /api/submit call
   * @param {(m:string)=>void} cb.onError
   * @param {(s:object)=>void} [cb.onSample]
   * @param {(u:object)=>void} [cb.onWork]
   */
  constructor({ onStats, onSubmit, onError, onSample, onWork }) {
    this.onStats = onStats; this.onSubmit = onSubmit; this.onError = onError; this.onSample = onSample; this.onWork = onWork;
    this.workers = [];
    this.running = false;
    this.paused = false;
    this.duty = 0.25;
    this.threads = 1;
    this.roomId = null;
    this.address = null;
    this.totalHashes = 0;
    this.unreported = 0;
    this.best = null;          // { hash, zeros }
    this.jobBest = null;       // { hash, zeros } for current job
    this.bestCandidate = null; // { jobId, extranonce, nonce } for server verification
    this.samples = [];         // [{t, n}] for hashrate
    this.startedAt = 0;
    this.activeWork = null;
    this.lastSample = null;
    this.jobBest = null;
    this.lastSampleEmit = 0;
    this.submittedJobs = new Set();
    this.submitting = false;
    this.cooldownUntil = 0;
    this.lastFeedAt = 0;
    this.workSeq = 0;
    this.jobEpoch = 0;
    this.clientId = stableTabClientId();
    this.lastReportedRate = 0;
    this.reportTimer = null;
    this.statsTimer = null;
  }

  get hashrate() {
    const now = performance.now();
    const WINDOW_MS = 2500;
    this.samples = this.samples.filter((s) => now - s.t < WINDOW_MS);
    if (!this.samples.length) return 0;
    const elapsedSec = Math.min(WINDOW_MS / 1000, Math.max(0.2, (now - this.startedAt) / 1000));
    const n = this.samples.reduce((a, s) => a + s.n, 0);
    return n / elapsedSec;
  }

  start({ threads, duty, roomId = null, address = null }) {
    if (this.running) return;
    this.running = true;
    this.paused = false;
    this.startedAt = performance.now();
    this.samples = [];
    this.jobBest = null;
    this.bestCandidate = null;
    this.duty = duty; this.threads = threads;
    this.roomId = roomId;
    this.address = address;
    for (let i = 0; i < threads; i++) this.spawn();
    this.reportTimer = setInterval(() => this.report(), 2000);
    this.statsTimer = setInterval(() => this.emitStats(), 250);
    this.emitStats();
  }

  setAddress(address) {
    this.address = address || null;
  }

  setRoomId(roomId) {
    if (this.roomId === roomId) return;
    this.roomId = roomId;
    if (this.running) this.newJob();
  }

  stop() {
    this.running = false;
    this.submitting = false;
    this.cooldownUntil = 0;
    this.lastFeedAt = 0;
    this.samples = [];
    this.activeWork = null;
    this.lastSample = null;
    this.jobBest = null;
    for (const slot of this.workers) {
      clearTimeout(slot.retry);
      slot.worker.terminate();
    }
    this.workers = [];
    clearInterval(this.reportTimer); clearInterval(this.statsTimer);
    this.report(true);
    this.lastReportedRate = 0;
    this.emitStats();
  }

  setPaused(paused) {
    if (!this.running || this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.samples = [];
      for (const s of this.workers) {
        clearTimeout(s.retry);
        s.retry = null;
        if (s.busy) s.worker.postMessage({ type: 'stop' });
      }
      this.report(true);
    } else {
      this.startedAt = performance.now();
      for (const s of this.workers) if (!s.busy && !s.fetching && !this.submitting) this.feed(s);
    }
    this.emitStats();
  }

  setDuty(duty) {
    this.duty = duty;
    if (this.running) {
      this.samples = [];
      this.startedAt = performance.now();
    }
    for (const s of this.workers) s.worker.postMessage({ type: 'duty', duty });
  }

  setThreads(n) {
    this.threads = n;
    if (!this.running) return;
    this.samples = [];
    this.startedAt = performance.now();
    while (this.workers.length < n) this.spawn();
    while (this.workers.length > n) {
      const slot = this.workers.pop();
      clearTimeout(slot.retry);
      slot.worker.terminate();
    }
  }

  /** New job from the server (new block / round): abandon current units. */
  newJob(info = null) {
    this.jobEpoch += 1;
    this.jobBest = null;
    if (info?.reason === 'block-found') {
      this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + 1000);
    }
    for (const s of this.workers) {
      clearTimeout(s.retry);
      s.retry = null;
      if (s.busy) s.worker.postMessage({ type: 'stop' });
      else if (!s.fetching && this.running && !this.paused && !this.submitting) this.feed(s);
    }
  }

  spawn() {
    const worker = new Worker('/js/worker.js', { type: 'module' });
    const slot = { worker, busy: false, fetching: false, seq: 0, retry: null };
    worker.onmessage = (e) => this.onMessage(slot, e.data);
    worker.onerror = (e) => this.onError?.(`Worker error: ${e.message || e}`);
    this.workers.push(slot);
    this.feed(slot);
  }

  scheduleFeed(slot, delayMs) {
    clearTimeout(slot.retry);
    slot.retry = setTimeout(() => {
      slot.retry = null;
      this.feed(slot);
    }, Math.max(0, Math.ceil(delayMs)));
  }

  async feed(slot) {
    if (!this.running || this.paused || this.submitting || slot.busy || slot.fetching || !this.workers.includes(slot)) return;
    clearTimeout(slot.retry);
    slot.retry = null;
    const now = performance.now();
    const wait = Math.max(this.cooldownUntil - now, (this.lastFeedAt + 250) - now);
    if (wait > 0) {
      this.scheduleFeed(slot, wait);
      return;
    }
    slot.fetching = true;
    this.lastFeedAt = now;
    const epoch = this.jobEpoch;
    try {
      const workUrl = this.roomId ? `/api/work?roomId=${encodeURIComponent(this.roomId)}` : '/api/work';
      const res = await fetch(workUrl, { cache: 'no-store' });
      if (res.status === 204) { this.scheduleFeed(slot, 2000); return; }
      if (res.status === 429) {
        const retryAfterSec = Number(res.headers.get('Retry-After')) || 5;
        const backoff = Math.max(5000, retryAfterSec * 1000);
        this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + backoff);
        this.onError?.('work HTTP 429 (backing off…)');
        this.scheduleFeed(slot, backoff);
        return;
      }
      if (!res.ok) throw new Error(`work HTTP ${res.status}`);
      const unit = await res.json();
      if (!this.running || this.paused || this.submitting || !this.workers.includes(slot)) return;
      if (epoch !== this.jobEpoch) {
        this.scheduleFeed(slot, Math.max(0, this.cooldownUntil - performance.now()));
        return;
      }
      const seq = ++this.workSeq;
      slot.seq = seq;
      slot.busy = true;
      slot.unit = unit;
      this.activeWork = unit;
      this.onWork?.(unit);
      slot.worker.postMessage({ type: 'work', unit, duty: this.duty, seq });
    } catch (err) {
      this.onError?.(err.message);
      this.scheduleFeed(slot, 3000);
    } finally {
      slot.fetching = false;
    }
  }

  onMessage(slot, msg) {
    if (msg.type === 'progress') {
      const now = performance.now();
      const firstBatch = this.samples.length === 0;
      this.totalHashes += msg.hashes;
      this.unreported += msg.hashes;
      this.samples.push({ t: now, n: msg.hashes });
      if (firstBatch) this.emitStats();
      if (msg.best) {
        const zeros = leadingZeroBits(msg.best.hash);
        if (!this.best || msg.best.hash < this.best.hash) {
          this.best = { hash: msg.best.hash, zeros };
        }
        if (!this.jobBest || msg.best.hash < this.jobBest.hash) {
          this.jobBest = { hash: msg.best.hash, zeros };
          this.bestCandidate = { jobId: msg.best.jobId, extranonce: msg.best.extranonce, nonce: msg.best.nonce };
        }
      }
      if (msg.sampleNonce !== undefined && msg.sampleHash && slot.unit) {
        this.lastSample = { work: slot.unit, nonce: msg.sampleNonce, hash: msg.sampleHash };
        if (now - this.lastSampleEmit >= 70) {
          this.lastSampleEmit = now;
          this.onSample?.(this.lastSample);
        }
      }
    } else if (msg.type === 'found') {
      this.handleFound(msg);
    } else if (msg.type === 'done') {
      if (msg.seq !== undefined && msg.seq !== slot.seq) return;
      slot.busy = false;
      if (this.running && !this.paused && !this.submitting) this.feed(slot);
    } else if (msg.type === 'error') {
      this.onError?.(msg.message);
    }
  }

  async handleFound(msg) {
    if (this.submittedJobs.has(msg.jobId)) return;
    this.submittedJobs.add(msg.jobId);
    if (this.submittedJobs.size > 32) {
      const oldest = this.submittedJobs.values().next().value;
      this.submittedJobs.delete(oldest);
    }
    this.submitting = true;
    this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + 1000);
    for (const s of this.workers) {
      clearTimeout(s.retry);
      s.retry = null;
      s.worker.postMessage({ type: 'stop' });
    }
    try {
      await this.submit(msg);
    } finally {
      this.submitting = false;
      if (this.running && !this.paused) {
        for (const s of this.workers) if (!s.busy && !s.fetching) this.feed(s);
      }
    }
  }

  async submit({ jobId, extranonce, nonce, hash }) {
    try {
      const res = await fetch('/api/submit', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, extranonce, nonce, roomId: this.roomId, address: this.address, rate: Math.round(this.hashrate) }),
      });
      if (res.status === 429) {
        const retryAfterSec = Number(res.headers.get('Retry-After')) || 5;
        const backoff = Math.max(5000, retryAfterSec * 1000);
        this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + backoff);
        this.onError?.('Submit rate-limited (backing off…)');
        return;
      }
      if (!res.ok) {
        this.onError?.(`Submit HTTP ${res.status}`);
        return;
      }
      const body = await res.json();
      this.onSubmit?.({ ...body, localHash: hash });
    } catch (err) {
      this.onError?.(`Submit failed: ${err.message}`);
    }
  }

  async report(force = false) {
    const hashes = this.unreported;
    const liveRate = this.running && !this.paused ? Math.round(this.hashrate) : 0;
    if (!force && !hashes && !this.bestCandidate && liveRate === this.lastReportedRate) return;
    this.unreported = 0;
    const best = this.bestCandidate;
    this.bestCandidate = null;
    this.lastReportedRate = liveRate;
    try {
      await fetch('/api/progress', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hashes, rate: liveRate, clientId: this.clientId, address: this.address, best, roomId: this.roomId }),
      });
    } catch { /* display-only, ignore */ }
  }

  beaconStop() {
    if (!this.running && !(this.lastReportedRate > 0)) return;
    const payload = JSON.stringify({
      hashes: this.unreported,
      rate: 0,
      clientId: this.clientId,
      address: this.address,
      roomId: this.roomId,
    });
    this.unreported = 0;
    this.lastReportedRate = 0;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        navigator.sendBeacon('/api/progress', new Blob([payload], { type: 'application/json' }));
      }
    } catch { /* ignore */ }
  }

  emitStats() {
    this.onStats?.({
      running: this.running, paused: this.paused, threads: this.workers.length,
      hashrate: this.hashrate, lastReportedRate: this.lastReportedRate,
      totalHashes: this.totalHashes, best: this.best,
      activeWork: this.activeWork, lastSample: this.lastSample,
    });
  }
}

export function leadingZeroBits(hashHex) {
  let bits = 0;
  for (const ch of hashHex) {
    const v = parseInt(ch, 16);
    if (v === 0) { bits += 4; continue; }
    return bits + Math.clz32(v) - 28;
  }
  return bits;
}
