// SPDX-License-Identifier: MIT
/**
 * Mining Web Worker: double-SHA-256 over an 80-byte block header.
 *
 * Optimizations: the first 64 header bytes are constant for a work unit, so
 * their SHA-256 midstate is computed once; each nonce costs 2 compressions.
 * Work is done in batches; between batches we sleep to honour the duty cycle
 * (throttle) and to receive stop/throttle messages.
 */
import { compress, IV, bytesToWordsBE } from '/shared/sha256.js';

let current = null;   // { unit, aborted }
let duty = 0.25;      // fraction of time spent hashing
const BATCH_TARGET_MS = 40;

const bswap = (x) => (((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24)) >>> 0;
const hex8 = (x) => (x >>> 0).toString(16).padStart(8, '0');

// zero-delay yield (setTimeout(0) is clamped to >= 4 ms when nested)
const channel = new MessageChannel();
const yieldQueue = [];
channel.port1.onmessage = () => yieldQueue.shift()?.();
const yieldNow = () => new Promise((r) => { yieldQueue.push(r); channel.port2.postMessage(0); });
const sleep = (ms) => (ms < 1 ? yieldNow() : new Promise((r) => setTimeout(r, ms)));

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'work') {
    if (current) current.aborted = true;
    if (msg.duty) duty = msg.duty;
    const job = { unit: msg.unit, seq: msg.seq ?? 0, aborted: false };
    current = job;
    run(job).catch((err) => self.postMessage({ type: 'error', message: String(err) }));
  } else if (msg.type === 'stop') {
    if (current) current.aborted = true;
  } else if (msg.type === 'duty') {
    duty = Math.min(1, Math.max(0.05, msg.duty));
  }
};

async function run(job) {
  const { unit } = job;
  const prefix = hexToBytes(unit.headerPrefix); // 76 bytes
  const targetWords = bytesToWordsBE(hexToBytes(unit.target)); // 8 words, most-significant first

  const midstate = compress(new Uint32Array(IV), bytesToWordsBE(prefix.subarray(0, 64)));

  // Second 64-byte block of the header: bytes 64..75 + nonce + padding (length = 640 bits)
  const tail = new Uint32Array(16);
  const t = bytesToWordsBE(prefix.subarray(64, 76));
  tail[0] = t[0]; tail[1] = t[1]; tail[2] = t[2];
  tail[4] = 0x80000000; tail[15] = 640;

  // Block for the second SHA-256 over the 32-byte digest (length = 256 bits)
  const second = new Uint32Array(16);
  second[8] = 0x80000000; second[15] = 256;

  const s1 = new Uint32Array(8);
  const s2 = new Uint32Array(8);
  const w = new Uint32Array(64);

  let nonce = unit.nonceStart >>> 0;
  const end = unit.nonceStart + unit.nonceCount; // may equal 2^32
  let batch = 4096;
  let pending = 0;
  let bestD0 = 0xffffffff, bestD1 = 0xffffffff, bestNonce = -1, bestHash = null;
  const t0w = targetWords[0];

  while (!job.aborted && nonce < end) {
    const started = performance.now();
    const batchStart = nonce;
    const stop = Math.min(end, nonce + batch);
    let foundHit = false;
    for (; nonce < stop; nonce++) {
      tail[3] = bswap(nonce); // header stores nonce little-endian
      s1.set(midstate);
      compress(s1, tail, 0, w);
      for (let i = 0; i < 8; i++) second[i] = s1[i];
      s2.set(IV);
      compress(s2, second, 0, w);

      // Display-order hash words: D0 = bswap(H7), D1 = bswap(H6) ...
      const d0 = bswap(s2[7]);
      if (d0 < bestD0 || (d0 === bestD0 && bswap(s2[6]) < bestD1)) {
        bestD0 = d0; bestD1 = bswap(s2[6]); bestNonce = nonce;
        bestHash = Array.from({ length: 8 }, (_, i) => hex8(bswap(s2[7 - i]))).join('');
      }
      if (d0 <= t0w && meets(s2, targetWords)) {
        const hash = Array.from({ length: 8 }, (_, i) => hex8(bswap(s2[7 - i]))).join('');
        const elapsedHit = performance.now() - started;
        self.postMessage({
          type: 'progress',
          hashes: nonce - batchStart + 1,
          ms: elapsedHit,
          sampleNonce: nonce,
          sampleHash: hash,
          best: { hash, nonce, jobId: unit.jobId, extranonce: unit.extranonce },
        });
        self.postMessage({ type: 'found', jobId: unit.jobId, extranonce: unit.extranonce, nonce, hash });
        foundHit = true;
        job.aborted = true;
        break;
      }
    }
    if (foundHit) break;
    const sampleNonce = stop - 1;
    const sampleHash = Array.from({ length: 8 }, (_, i) => hex8(bswap(s2[7 - i]))).join('');
    pending += stop - batchStart;
    const elapsed = performance.now() - started;
    // adapt batch size to ~BATCH_TARGET_MS of work
    if (elapsed > 0) batch = Math.max(256, Math.min(1 << 20, Math.round(batch * (BATCH_TARGET_MS / elapsed))));
    self.postMessage({
      type: 'progress', hashes: pending, ms: elapsed,
      sampleNonce, sampleHash,
      best: bestHash ? { hash: bestHash, nonce: bestNonce, jobId: unit.jobId, extranonce: unit.extranonce } : null,
    });
    pending = 0;
    bestHash = null; // only report improvements once; main thread keeps global best
    // duty cycle: sleep so that hashing takes `duty` fraction of wall time
    await sleep(duty >= 1 ? 0 : elapsed * (1 - duty) / duty);
  }
  if (current === job) current = null;
  self.postMessage({ type: 'done', jobId: unit.jobId, seq: job.seq, aborted: job.aborted });
}

function meets(state, targetWords) {
  for (let i = 0; i < 8; i++) {
    const d = bswap(state[7 - i]);
    if (d < targetWords[i]) return true;
    if (d > targetWords[i]) return false;
  }
  return true;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
