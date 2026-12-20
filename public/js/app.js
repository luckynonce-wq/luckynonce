// SPDX-License-Identifier: MIT
import { decodeAddress } from '/shared/address.js';
import { Miner } from '/js/miner.js';
import * as fmt from '/js/format.js';
import { initTour } from '/js/tour.js';
import { initSourceDrawer } from '/js/sourceDrawer.js';
import { initMiniWidget } from '/js/widget.js';

const PREFS_KEY = 'luckynonce.prefs.v1';

const $ = (id) => document.getElementById(id);
const els = {
  menuBtn: $('menu-btn'),
  howDialog: $('how-dialog'),
  howClose: $('how-close'),
  btcMiningLink: $('btc-mining-link'),
  apartLink: $('apart-link'),
  howAsicLink: $('how-asic-link'),
  btcDialog: $('btc-dialog'),
  btcClose: $('btc-close'),
  apartDialog: $('apart-dialog'),
  apartClose: $('apart-close'),
  installBtn: $('install-btn'),
  widgetBtn: $('widget-btn'),
  howInstallBtn: $('how-install-btn'),
  iosInstallDialog: $('ios-install-dialog'),
  iosInstallClose: $('ios-install-close'),
  chainBadge: $('chain-badge'),
  btcPrice: $('btc-price'),
  btcPriceVal: $('btc-price-val'),
  nodeStatus: $('node-status'),
  consensusBadge: $('consensus-badge'),
  hdrVersionHex: $('hdr-version-hex'),
  hdrPrevHex: $('hdr-prev-hex'),
  hdrMerkleHex: $('hdr-merkle-hex'),
  hdrTimeHex: $('hdr-time-hex'),
  hdrBitsHex: $('hdr-bits-hex'),
  hdrNonceHex: $('hdr-nonce-hex'),
  nonceCell: $('nonce-cell'),
  vizLiveHash: $('viz-live-hash'),
  vizTargetHash: $('viz-target-hash'),
  bannerLabel: $('banner-label'),
  bannerCountdown: $('banner-countdown'),
  bannerCta: $('banner-cta'),
  modeRoomBtn: $('mode-room-btn'),
  modeSoloBtn: $('mode-solo-btn'),
  mineForm: $('mine-form'),
  address: $('address'),
  mineBtn: $('mine-btn'),
  joinStatus: $('join-status'),
  coolMode: $('cool-mode'),
  benchBtn: $('bench-btn'),
  microStats: $('micro-stats'),
  myRate: $('my-rate'),
  myHashes: $('my-hashes'),
  myZeros: $('my-zeros'),
  advancedControls: $('advanced-controls'),
  threads: $('threads'),
  throttle: $('throttle'),
  throttleOut: $('throttle-out'),
  remember: $('remember'),
  autoRejoin: $('auto-rejoin'),
  fiatToggle: $('fiat-toggle'),
  roomLabelDrawer: $('room-label-drawer'),
  participants: $('participants'),
  queueCountDrawer: $('queue-count-drawer'),
  queueList: $('queue-list'),
  stratumDrawer: $('stratum-drawer'),
  stratumBox: $('stratum-box'),
  stratumRigs: $('stratum-rigs'),
  stratumUrl: $('stratum-url'),
  stratumUser: $('stratum-user'),
  stratumHostOnly: $('stratum-host-only'),
  stratumPortOnly: $('stratum-port-only'),
  stratumCpuminerCmd: $('stratum-cpuminer-cmd'),
  stratumCopyUrl: $('stratum-copy-url'),
  stratumCopyUser: $('stratum-copy-user'),
  stratumCopyCmd: $('stratum-copy-cmd'),
  blocks: $('blocks'),
  slotCount: $('slot-count'),
  slotCap: $('slot-cap'),
  inBlockLabel: $('in-block-label'),
  slots: $('slots'),
  sideTimerLabel: $('side-timer-label'),
  countdown: $('countdown'),
  roundPhase: $('round-phase'),
  splitFrac: $('split-frac'),
  splitShare: $('split-share'),
  roomOdds: $('room-odds'),
  myBlocksRow: $('my-blocks-row'),
  sideBlocksLabel: $('side-blocks-label'),
  myBlocksCount: $('my-blocks-count'),
  roomRate: $('room-rate'),
  sideMyRate: $('side-my-rate'),
  roomsCount: $('rooms-count'),
  minersCount: $('miners-count'),
  netHeight: $('net-height'),
  tipAge: $('tip-age'),
  queueCount: $('queue-count'),
  lbMiningRooms: $('lb-mining-rooms'),
  lbMiningUsers: $('lb-mining-users'),
  lbBlocksFound: $('lb-blocks-found'),
  blocksDrawer: $('blocks-drawer'),
  blocksTotalCount: $('blocks-total-count'),
  blocksTotalBtc: $('blocks-total-btc'),
  blocksHistoryBody: $('blocks-history-body'),
  txDrawer: $('tx-drawer'),
  txDrawerCount: $('tx-drawer-count'),
  txSummary: $('tx-summary'),
  txRefreshBtn: $('tx-refresh-btn'),
  txList: $('tx-list'),
  txFooter: $('tx-footer'),
  txMoreBtn: $('tx-more-btn'),
  leaderboardBody: $('leaderboard-body'),
  groupHashrateLeaderboardBody: $('group-hashrate-leaderboard-body'),
  hashrateLeaderboardBody: $('hashrate-leaderboard-body'),
  slotTooltip: $('slot-tooltip'),
  toastRegion: $('toast-region'),
  srAnnouncer: $('sr-announcer'),
};

const defaultPrefs = {
  mode: 'room',
  address: '',
  remember: true,
  autoRejoin: true,
  coolMode: true,
  threads: 1,
  throttle: 25,
  showUsd: false,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...defaultPrefs };
    return { ...defaultPrefs, ...JSON.parse(raw) };
  } catch {
    return { ...defaultPrefs };
  }
}

const prefs = loadPrefs();

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      ...prefs,
      address: prefs.remember ? prefs.address : '',
    }));
  } catch { /* ignore storage errors */ }
}

let state = null;
let sseConnected = false;
let clockOffset = 0;
let myAddress = '';
const SESSION_JOINED_KEY = 'luckynonce.sessionJoined.v1';
let sessionJoined = false;
try { sessionJoined = sessionStorage.getItem(SESSION_JOINED_KEY) === '1'; } catch { /* ignore */ }
function setSessionJoined(val) {
  sessionJoined = Boolean(val);
  try {
    if (sessionJoined) sessionStorage.setItem(SESSION_JOINED_KEY, '1');
    else sessionStorage.removeItem(SESSION_JOINED_KEY);
  } catch { /* ignore */ }
}
let armed = true; // joining automatically arms mining when your room locks
let addressInteracted = false;
let autoRejoinedKey = null;
let autoRejoinInFlight = false;
let autoRejoinRetryAt = 0;
let btcUsdPrice = null;
let prevBtcUsd = null;
let priceTickTimer = null;
let lastMinerStats = { running: false, paused: false, threads: 1, hashrate: 0, lastReportedRate: 0, totalHashes: 0, best: null, activeWork: null, lastSample: null };
const BENCH_DURATION_MS = 10_000;
const BENCH_WARMUP_MS = 1_000;
const ASIC_THRESHOLD_HPS = 1_000_000_000;
let bench = null;
let measuredHashrate = 0;
let measuredConfig = { threads: 1, duty: 0.25 };
let hoveredSlotIndex = -1;
let toastSeq = 0;
let lastFocusedBeforeToast = null;
const ADDRESS_TYPE_LABELS = {
  p2tr: 'Taproot',
  p2wpkh: 'Native SegWit',
  p2wsh: 'SegWit Script',
  p2pkh: 'Legacy',
  p2sh: 'P2SH',
};
const txView = { key: null, data: null, items: [], loading: false };

// Hamburger pop-out & Bitcoin explanation modal (native modal + Safari closedby fallback)
function bindModalDismiss(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, d) => {
    const r = d.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
  dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
}
els.menuBtn.addEventListener('click', () => els.howDialog.showModal());
els.howClose.addEventListener('click', () => els.howDialog.close());
els.btcMiningLink?.addEventListener('click', () => {
  if (els.howDialog.open) els.howDialog.close();
  els.btcDialog.showModal();
});
els.apartLink?.addEventListener('click', () => {
  if (els.howDialog.open) els.howDialog.close();
  els.apartDialog?.showModal();
});
let stratumFlashTimer = null;
let stratumFlashCleanup = null;
function flashStratumInstructions() {
  const target = els.stratumBox;
  if (!target) return;
  if (stratumFlashCleanup) stratumFlashCleanup();
  void target.offsetWidth;
  target.classList.add('flash-highlight');
  const cleanup = (e) => {
    if (e && e.target !== target && e.animationName !== 'stratum-flash-overlay' && e.animationName !== 'stratum-flash-border') return;
    clearTimeout(stratumFlashTimer);
    target.classList.remove('flash-highlight');
    target.removeEventListener('animationend', cleanup);
    if (stratumFlashCleanup === cleanup) stratumFlashCleanup = null;
  };
  stratumFlashCleanup = cleanup;
  target.addEventListener('animationend', cleanup);
  stratumFlashTimer = setTimeout(() => cleanup(), 2100);
}

els.howAsicLink?.addEventListener('click', () => {
  if (els.howDialog.open) els.howDialog.close();
  if (els.stratumDrawer) {
    els.stratumDrawer.hidden = false;
    els.stratumDrawer.open = true;
    els.stratumDrawer.scrollIntoView({ behavior: 'smooth', block: 'center' });
    els.stratumDrawer.querySelector('summary')?.focus();
    flashStratumInstructions();
  }
});
els.btcClose?.addEventListener('click', () => els.btcDialog.close());
els.apartClose?.addEventListener('click', () => els.apartDialog?.close());
els.iosInstallClose?.addEventListener('click', () => els.iosInstallDialog?.close());
bindModalDismiss(els.howDialog);
bindModalDismiss(els.btcDialog);
bindModalDismiss(els.apartDialog);
bindModalDismiss(els.iosInstallDialog);

// PWA Service Worker + Android/iOS install triggers
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  });
}

let deferredInstallPrompt = null;
const isStandalonePwa = () =>
  window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;
const isIosBrowser = () =>
  (/iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
  && !window.MSStream;

function syncInstallButtons() {
  const show = !isStandalonePwa() && (Boolean(deferredInstallPrompt) || isIosBrowser());
  if (els.installBtn) els.installBtn.hidden = !show;
  if (els.howInstallBtn) els.howInstallBtn.hidden = !show;
}

async function handleInstallClick() {
  if (els.howDialog?.open) els.howDialog.close();
  if (deferredInstallPrompt) {
    const promptEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    syncInstallButtons();
    try {
      await promptEvent.prompt();
      await promptEvent.userChoice;
    } catch { /* ignore prompt cancel */ }
    return;
  }
  if (isIosBrowser() && els.iosInstallDialog) {
    els.iosInstallDialog.showModal();
  }
}

els.installBtn?.addEventListener('click', handleInstallClick);
els.howInstallBtn?.addEventListener('click', handleInstallClick);

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  syncInstallButtons();
});

window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null;
  syncInstallButtons();
  showToast('LUCKY_NONCE installed as an app.');
});

syncInstallButtons();

// Populate thread options
const maxThreads = Math.max(1, navigator.hardwareConcurrency || 4);
for (let i = 1; i <= maxThreads; i++) {
  const opt = document.createElement('option');
  opt.value = String(i);
  opt.textContent = `${i}`;
  els.threads.appendChild(opt);
}

// Initialize controls from prefs
els.remember.checked = Boolean(prefs.remember);
els.autoRejoin.checked = Boolean(prefs.autoRejoin);
els.coolMode.checked = Boolean(prefs.coolMode);
els.threads.value = String(Math.min(maxThreads, Math.max(1, Number(prefs.threads) || 1)));
els.throttle.value = String(Math.min(100, Math.max(10, Number(prefs.throttle) || 25)));
els.throttleOut.textContent = `${els.throttle.value}%`;
els.fiatToggle.checked = Boolean(prefs.showUsd);
if (prefs.remember && prefs.address) {
  els.address.value = prefs.address;
  myAddress = prefs.address.trim();
}

const miner = new Miner({
  onStats: (stats) => {
    lastMinerStats = stats;
    renderMinerUI();
    renderHeaderVisualizer();
  },
  onSample: (sample) => {
    lastMinerStats.lastSample = sample;
    lastMinerStats.activeWork = sample.work;
    renderHeaderVisualizer();
  },
  onSubmit: (res) => {
    if (res.accepted) {
      setStatus(`Block #${res.height} accepted (${res.hash.slice(0, 16)}…)`, 'good');
    } else if (res.reason && res.reason !== 'stale-job' && res.reason !== 'already-solved') {
      setStatus(`Rejected (${res.reason}${res.detail ? `: ${res.detail}` : ''})`, 'warn');
    }
  },
  onWork: () => {
    if (els.joinStatus.classList.contains('bad') && els.joinStatus.textContent.startsWith('Miner error:')) {
      setStatus('');
    }
  },
  onError: (msg) => {
    setStatus(`Miner error: ${msg}`, 'bad');
  },
});

function syncModeButtons() {
  const isSolo = prefs.mode === 'solo';
  if (els.modeRoomBtn) {
    els.modeRoomBtn.classList.toggle('active', !isSolo);
    els.modeRoomBtn.setAttribute('aria-pressed', String(!isSolo));
  }
  if (els.modeSoloBtn) {
    els.modeSoloBtn.classList.toggle('active', isSolo);
    els.modeSoloBtn.setAttribute('aria-pressed', String(isSolo));
  }
}

syncModeButtons();

function myRooms() {
  if (!state) return { active: null, waiting: null, solo: null, display: null };
  const active = myAddress
    ? state.activeRooms?.find((r) => r.participants.some((p) => p.address === myAddress)) || null
    : null;
  const waiting = myAddress
    ? state.waitingRooms?.find((r) => r.participants.some((p) => p.address === myAddress)) || null
    : null;
  const solo = myAddress
    ? state.soloRooms?.find((r) => r.participants.some((p) => p.address === myAddress)) || null
    : null;

  if (prefs.mode === 'solo') {
    const display = solo || {
      id: null,
      roomNumber: null,
      solo: true,
      phase: 'ready',
      count: 0,
      participants: [],
      hashrate: 0,
      split: state.network ? computePreviewSplit(state.network.coinbaseValueSats, 1) : null,
    };
    return { active, waiting, solo, display };
  }

  const openWaiting = state.waitingRooms?.find((r) => r.count < state.capacity)
    || state.waitingRooms?.[state.waitingRooms.length - 1]
    || null;
  const display = active || waiting || openWaiting || state.activeRooms?.[0] || null;
  return { active, waiting, solo, display };
}

function currentMinerSettings() {
  if (els.coolMode.checked) {
    return { threads: 1, duty: 0.25 };
  }
  return {
    threads: Math.max(1, Number(els.threads.value) || 1),
    duty: Math.min(1, Math.max(0.1, (Number(els.throttle.value) || 25) / 100)),
  };
}

function computeBenchRate(b, now = performance.now()) {
  let steadySum = 0;
  let hasSteady = false;
  for (const ws of b.workerStats) {
    if (ws.steadyHashes > 0 && ws.lastSteadyAt > ws.firstSteadyAt) {
      steadySum += ws.steadyHashes / ((ws.lastSteadyAt - ws.firstSteadyAt) / 1000);
      hasSteady = true;
    }
  }
  if (hasSteady) return steadySum;
  return b.hashes / Math.max(0.2, (now - (b.firstProgressAt || b.startedAt)) / 1000);
}

function stopBenchmark(completed = false) {
  if (!bench) return;
  const b = bench;
  bench = null;
  clearTimeout(b.timer);
  clearInterval(b.uiTimer);
  for (const w of b.workers) w.terminate();
  const rate = computeBenchRate(b);
  if (b.hashes > 0 && rate > 0) {
    measuredHashrate = Math.round(rate);
    measuredConfig = { threads: b.threads, duty: b.duty };
  }
  if (completed && measuredHashrate > 0) {
    const modeNote = els.coolMode.checked ? 'Cool Mode' : `${b.threads}T · ${Math.round(b.duty * 100)}%`;
    setStatus(`Measured ${fmt.rate(measuredHashrate)} (${modeNote} · 10s avg)`, 'good');
  }
  renderMinerUI();
  renderHeaderVisualizer();
}

function startBenchmark() {
  if (miner.running) return;
  if (bench) {
    stopBenchmark(false);
    return;
  }
  const cfg = currentMinerSettings();
  const snap = buildHeaderSnapshot();
  const prefix = snap?.prefix || ('00000020' + '00'.repeat(72));
  const b = {
    active: true,
    workers: [],
    startedAt: performance.now(),
    durationMs: BENCH_DURATION_MS,
    firstProgressAt: 0,
    workerStats: [],
    hashes: 0,
    prefix,
    nonce: 0,
    hash: null,
    threads: cfg.threads,
    duty: cfg.duty,
    timer: null,
    uiTimer: null,
  };
  bench = b;

  for (let i = 0; i < cfg.threads; i++) {
    const ws = { firstSteadyAt: 0, lastSteadyAt: 0, steadyHashes: 0 };
    b.workerStats.push(ws);
    const w = new Worker('/js/worker.js', { type: 'module' });
    w.onmessage = (e) => {
      if (bench !== b) return;
      const msg = e.data;
      if (msg.type === 'progress') {
        const now = performance.now();
        if (!b.firstProgressAt) b.firstProgressAt = now;
        b.hashes += msg.hashes;
        if (msg.sampleNonce !== undefined) b.nonce = msg.sampleNonce;
        if (msg.sampleHash) b.hash = msg.sampleHash;
        if (now - b.firstProgressAt >= BENCH_WARMUP_MS) {
          if (!ws.firstSteadyAt) ws.firstSteadyAt = now;
          else {
            ws.steadyHashes += msg.hashes;
            ws.lastSteadyAt = now;
          }
        }
      }
    };
    w.postMessage({
      type: 'work',
      duty: cfg.duty,
      unit: {
        jobId: 'bench',
        extranonce: 0,
        nonceStart: i * 10_000_000,
        nonceCount: 1_000_000_000,
        headerPrefix: prefix,
        target: '0'.repeat(64),
      },
    });
    b.workers.push(w);
  }

  b.uiTimer = setInterval(() => {
    if (bench !== b) return;
    renderMinerUI();
    renderHeaderVisualizer();
  }, 80);

  b.timer = setTimeout(() => stopBenchmark(true), BENCH_DURATION_MS);
  renderMinerUI();
  renderHeaderVisualizer();
}

function startMinerIfReady() {
  const { active, solo } = myRooms();
  const target = prefs.mode === 'solo' ? solo : active;
  if (!target) {
    if (miner.running) miner.stop();
    return;
  }
  if (armed) setSessionJoined(true);
  if (miner.running) {
    stopBenchmark(false);
    miner.setRoomId(target.id);
    miner.setAddress(myAddress);
    return;
  }
  if (!armed) return;
  stopBenchmark(false);
  const cfg = currentMinerSettings();
  miner.start({ threads: cfg.threads, duty: cfg.duty, roomId: target.id, address: myAddress });
  renderMinerUI();
}

function syncCoolModeUI() {
  const cool = els.coolMode.checked;
  els.advancedControls.classList.toggle('disabled', cool);
  els.threads.disabled = cool;
  els.throttle.disabled = cool;
  const cfg = currentMinerSettings();
  miner.setThreads(cfg.threads);
  miner.setDuty(cfg.duty);
  renderMinerUI();
}

function setStatus(text, tone = '') {
  els.joinStatus.textContent = text;
  els.joinStatus.className = tone ? `status ${tone}` : 'status';
}

function validateAddressField(showError = false) {
  const raw = els.address.value.trim();
  const chain = state?.chain || 'mainnet';
  if (!raw) {
    els.address.classList.remove('invalid');
    if (showError) {
      els.address.setAttribute('aria-invalid', 'true');
      els.address.setAttribute('aria-describedby', 'join-status');
      els.address.classList.add('invalid');
      setStatus('Enter a Bitcoin payout address.', 'bad');
    } else {
      els.address.setAttribute('aria-invalid', 'false');
      els.address.removeAttribute('aria-describedby');
      if (els.joinStatus.classList.contains('bad') || els.joinStatus.classList.contains('good')) setStatus('');
    }
    return null;
  }
  try {
    const decoded = decodeAddress(raw, chain);
    els.address.classList.remove('invalid');
    els.address.setAttribute('aria-invalid', 'false');
    els.address.removeAttribute('aria-describedby');
    if (els.joinStatus.classList.contains('bad')) setStatus('');
    return decoded;
  } catch (err) {
    if (showError || addressInteracted) {
      els.address.classList.add('invalid');
      els.address.setAttribute('aria-invalid', 'true');
      els.address.setAttribute('aria-describedby', 'join-status');
      setStatus(err.message || 'Invalid Bitcoin address.', 'bad');
    } else {
      els.address.classList.remove('invalid');
      els.address.setAttribute('aria-invalid', 'false');
      els.address.removeAttribute('aria-describedby');
    }
    return null;
  }
}

async function joinRoom(address, { silent = false } = {}) {
  try {
    const res = await fetch('/api/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (!silent) setStatus(data.error || 'Could not join room.', 'bad');
      return false;
    }
    myAddress = address;
    setSessionJoined(true);
    if (prefs.remember) {
      prefs.address = address;
      savePrefs();
    }
    if (!silent || (!miner.running && !els.joinStatus.textContent)) {
      setStatus(`Assigned to Room #${data.roomNumber} (${data.roomSize}/${data.capacity}) · starts at 00:00`, 'good');
    }
    return true;
  } catch (err) {
    if (!silent) setStatus(`Network error: ${err.message}`, 'bad');
    return false;
  }
}

async function startSoloMining(address, { silent = false } = {}) {
  try {
    const res = await fetch('/api/solo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (!silent) setStatus(data.error || 'Could not start solo mining.', 'bad');
      return null;
    }
    myAddress = address;
    setSessionJoined(true);
    if (prefs.remember) {
      prefs.address = address;
      savePrefs();
    }
    if (!silent) {
      setStatus('Solo mining active (100% reward · 0% site fee).', 'good');
    }
    return data;
  } catch (err) {
    if (!silent) setStatus(`Network error: ${err.message}`, 'bad');
    return null;
  }
}

async function stopSoloMining(roomId = null, address = myAddress) {
  try {
    await fetch('/api/solo/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, address, clientId: miner.clientId }),
    });
  } catch { /* best-effort */ }
}

async function maybeAutoRejoin() {
  if (prefs.mode === 'solo') return;
  if (!state || !armed || !els.autoRejoin.checked || !myAddress) return;
  const { active, waiting } = myRooms();
  if (active || waiting) setSessionJoined(true);
  if (!sessionJoined) return;
  if (waiting) {
    autoRejoinedKey = null;
    autoRejoinRetryAt = 0;
    return;
  }
  try { decodeAddress(myAddress, state.chain); } catch { return; }
  const key = `${state.roundNumber}:${state.nextRoundAt}`;
  if (autoRejoinInFlight || autoRejoinedKey === key || Date.now() < autoRejoinRetryAt) return;
  autoRejoinInFlight = true;
  autoRejoinedKey = key;
  const ok = await joinRoom(myAddress, { silent: true });
  autoRejoinInFlight = false;
  if (!ok) {
    if (autoRejoinedKey === key) autoRejoinedKey = null;
    autoRejoinRetryAt = Date.now() + 5000;
  }
}

function renderBtcPrice() {
  const price = state?.btcUsd;
  if (!Number.isFinite(price) || price <= 0) return;
  btcUsdPrice = price;
  if (!els.btcPriceVal || !els.btcPrice) return;
  els.btcPriceVal.textContent = price.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (prevBtcUsd !== null && price !== prevBtcUsd) {
    els.btcPrice.classList.remove('tick-up', 'tick-down');
    void els.btcPrice.offsetWidth;
    els.btcPrice.classList.add(price > prevBtcUsd ? 'tick-up' : 'tick-down');
    clearTimeout(priceTickTimer);
    priceTickTimer = setTimeout(() => els.btcPrice.classList.remove('tick-up', 'tick-down'), 450);
  }
  prevBtcUsd = price;
  miniWidget?.update(buildWidgetSnapshot());
}

// ------------------------------------------------------------------ 80-Byte Block Header Wireframe

function u32ToLEHex(n) {
  const v = n >>> 0;
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function reverseHex(hex) {
  let out = '';
  for (let i = hex.length - 2; i >= 0; i -= 2) out += hex.slice(i, i + 2);
  return out;
}

function spaceBytes(hex) {
  return hex.match(/.{1,2}/g)?.join(' ') || hex;
}

function setLeadingZeroHash(el, hex) {
  el.textContent = '';
  if (!hex) {
    el.textContent = '—';
    return;
  }
  const m = hex.match(/^0+/);
  const zeros = m ? m[0].length : 0;
  if (zeros > 0) {
    const span = document.createElement('span');
    span.className = 'lz';
    span.textContent = hex.slice(0, zeros);
    el.appendChild(span);
    el.appendChild(document.createTextNode(hex.slice(zeros)));
  } else {
    el.textContent = hex;
  }
}

function buildHeaderSnapshot() {
  const net = state?.network;
  if (bench?.active) {
    return {
      hashing: true,
      prefix: bench.prefix,
      nonceHex: u32ToLEHex(bench.nonce),
      liveHash: bench.hash,
      targetHex: net?.target || null,
      verified: net?.consensusVerified,
    };
  }
  const { active, solo } = myRooms();
  const mineTarget = prefs.mode === 'solo' ? solo : active;
  const sample = lastMinerStats.lastSample;
  const work = sample?.work || lastMinerStats.activeWork;

  if (work?.headerPrefix && work.headerPrefix.length === 152) {
    const nonce = sample?.nonce ?? work.nonceStart ?? 0;
    return {
      hashing: lastMinerStats.running && !lastMinerStats.paused,
      prefix: work.headerPrefix,
      nonceHex: u32ToLEHex(nonce),
      liveHash: sample?.hash || null,
      targetHex: work.target || net?.target,
      verified: work.consensusVerified ?? mineTarget?.consensusVerified ?? net?.consensusVerified,
    };
  }

  const refRoom = mineTarget || state?.activeRooms?.[0];
  if (refRoom?.previewHeaderPrefix && refRoom.previewHeaderPrefix.length === 152) {
    return {
      hashing: false,
      prefix: refRoom.previewHeaderPrefix,
      nonceHex: '00000000',
      liveHash: null,
      targetHex: net?.target,
      verified: refRoom.consensusVerified ?? net?.consensusVerified,
    };
  }

  if (net) {
    const verHex = u32ToLEHex(net.version ?? 0x20000000);
    const prevInternal = reverseHex(net.prevHash || '0'.repeat(64));
    const merklePlaceholder = '0'.repeat(64);
    const timeHex = u32ToLEHex(net.time || Math.floor(Date.now() / 1000));
    const bitsHex = u32ToLEHex(parseInt(net.bits || '1d00ffff', 16));
    return {
      hashing: false,
      prefix: verHex + prevInternal + merklePlaceholder + timeHex + bitsHex,
      nonceHex: '00000000',
      liveHash: null,
      targetHex: net.target,
      verified: net.consensusVerified,
    };
  }

  return null;
}

function renderHeaderVisualizer() {
  const snap = buildHeaderSnapshot();
  if (!snap) {
    els.nonceCell.classList.remove('hashing');
    els.hdrNonceHex.textContent = '00 00 00 00';
    els.vizLiveHash.textContent = '—';
    return;
  }

  els.nonceCell.classList.toggle('hashing', snap.hashing);
  els.hdrVersionHex.textContent = spaceBytes(snap.prefix.slice(0, 8));
  els.hdrPrevHex.textContent = snap.prefix.slice(8, 72);
  els.hdrMerkleHex.textContent = snap.prefix.slice(72, 136);
  els.hdrTimeHex.textContent = spaceBytes(snap.prefix.slice(136, 144));
  els.hdrBitsHex.textContent = spaceBytes(snap.prefix.slice(144, 152));
  els.hdrNonceHex.textContent = spaceBytes(snap.nonceHex);

  setLeadingZeroHash(els.vizLiveHash, snap.liveHash || lastMinerStats.best?.hash || null);
  setLeadingZeroHash(els.vizTargetHash, snap.targetHex || null);

  els.consensusBadge.hidden = snap.verified !== true;
  miniWidget?.update(buildWidgetSnapshot());
}

function renderMinerUI() {
  const s = lastMinerStats;
  const { active, waiting, solo, display } = myRooms();
  const isSolo = prefs.mode === 'solo';
  const myActive = isSolo ? solo : active;
  const typed = els.address.value.trim();

  if (s.running) {
    els.mineBtn.textContent = 'STOP MINING';
    els.mineBtn.classList.add('stop');
  } else if (myActive && (!typed || typed === myAddress)) {
    els.mineBtn.textContent = 'START MINING';
    els.mineBtn.classList.remove('stop');
  } else if (isSolo) {
    els.mineBtn.textContent = 'MINE SOLO';
    els.mineBtn.classList.remove('stop');
  } else if (waiting && typed === myAddress) {
    els.mineBtn.textContent = `JOINED · ROOM #${waiting.roomNumber}`;
    els.mineBtn.classList.add('stop');
  } else {
    els.mineBtn.textContent = 'JOIN';
    els.mineBtn.classList.remove('stop');
  }

  const benchRunning = Boolean(bench?.active);
  els.benchBtn.disabled = s.running;
  const remSec = benchRunning
    ? Math.max(1, Math.ceil((bench.startedAt + bench.durationMs - performance.now()) / 1000))
    : 0;
  els.benchBtn.textContent = benchRunning ? `STOP (${remSec}s)` : 'TEST HASHRATE';
  els.benchBtn.classList.toggle('active', benchRunning);

  const liveBenchRate = benchRunning ? computeBenchRate(bench) : 0;
  const myParticipant = myActive?.participants?.find((p) => p.address === myAddress) || null;
  const localBrowser = s.running && !s.paused ? s.hashrate : 0;
  const serverBrowserCount = myParticipant?.browserCount || 0;
  const otherBrowser = myParticipant
    ? (localBrowser > 0 && serverBrowserCount <= 1
      ? 0
      : Math.max(0, (myParticipant.browserRate || 0) - (s.lastReportedRate || 0)))
    : 0;
  const stratumRate = myParticipant?.stratumRate || 0;
  const combinedBrowser = localBrowser + otherBrowser;
  const combinedMyRate = combinedBrowser + stratumRate;
  const myBrowserCount = localBrowser > 0
    ? Math.max(1, serverBrowserCount)
    : (otherBrowser > 0 ? Math.max(1, serverBrowserCount - (s.lastReportedRate > 0 ? 1 : 0)) : 0);
  const myStratumCount = myParticipant?.stratumCount || 0;
  const myIsAsic = Boolean(myParticipant?.isAsic) || combinedMyRate >= ASIC_THRESHOLD_HPS;
  const mySourceLabel = formatMinerSources({
    browserCount: myBrowserCount,
    stratumCount: myStratumCount,
    isAsic: myIsAsic,
  });

  const shownRate = s.running ? s.hashrate : (benchRunning ? liveBenchRate : (combinedMyRate > 0 ? combinedMyRate : measuredHashrate));
  els.microStats.classList.toggle('live', (s.running && !s.paused) || benchRunning || combinedMyRate > 0);
  const shownRateText = fmt.rate(shownRate);
  els.myRate.textContent = !s.running && !benchRunning && combinedMyRate > 0 && mySourceLabel
    ? `${shownRateText} · ${mySourceLabel}`
    : shownRateText;
  if (els.sideMyRate) {
    if (benchRunning) {
      els.sideMyRate.textContent = fmt.rate(liveBenchRate);
    } else if (combinedMyRate > 0) {
      els.sideMyRate.textContent = mySourceLabel ? `${fmt.rate(combinedMyRate)} · ${mySourceLabel}` : fmt.rate(combinedMyRate);
    } else {
      els.sideMyRate.textContent = fmt.rate(measuredHashrate);
    }
  }
  els.myHashes.textContent = fmt.count(s.running ? s.totalHashes : (benchRunning ? bench.hashes : s.totalHashes));
  els.myZeros.textContent = s.best ? String(s.best.zeros) : '0';

  const roomRate = computeLiveRoomRate(display, myActive);
  els.roomRate.textContent = fmt.rate(roomRate);
  if (hoveredSlotIndex >= 0) updateSlotTooltip();
  renderOdds();
  miniWidget?.update(buildWidgetSnapshot());
}

function estimatedMyRate() {
  if (lastMinerStats.running && !lastMinerStats.paused && lastMinerStats.hashrate > 0) {
    return lastMinerStats.hashrate;
  }
  if (bench?.active) {
    const br = computeBenchRate(bench);
    if (br > 0) return br;
  }
  const cfg = currentMinerSettings();
  const base = measuredHashrate > 0 ? measuredHashrate : 500_000;
  const refFactor = Math.max(0.05, measuredConfig.threads * measuredConfig.duty);
  return base * ((cfg.threads * cfg.duty) / refFactor);
}

function computeLiveRoomRate(display, active) {
  if (display?.phase !== 'mining') return 0;
  const isMine = active?.id === display.id;
  const myLive = isMine && lastMinerStats.running && !lastMinerStats.paused
    ? (lastMinerStats.hashrate > 0 ? lastMinerStats.hashrate : estimatedMyRate())
    : 0;
  const myReported = isMine ? (lastMinerStats.lastReportedRate || 0) : 0;
  const othersRate = Math.max(0, (display.hashrate || 0) - myReported);
  return othersRate + myLive;
}

function renderOdds() {
  const targetHex = state?.network?.target;
  if (!targetHex) {
    els.roomOdds.textContent = '—';
    els.roomOdds.title = '';
    return;
  }
  const isMainnet = state.chain === 'mainnet';
  const expectedHashes = isMainnet
    ? 2 ** 256 / Number(BigInt('0x' + targetHex))
    : (state.network.mainnetDifficulty || 134_676_186_573_114) * (2 ** 32);
  const { active, solo, display } = myRooms();
  const isSolo = prefs.mode === 'solo';
  const myActive = isSolo ? solo : active;
  const count = Math.max(1, display?.count || 0);
  const roundSecs = state.roundSeconds || 600;
  const roundMins = Math.round(roundSecs / 60);
  const myRate = estimatedMyRate();
  const liveRoomRate = computeLiveRoomRate(display, myActive);
  const diffNote = isMainnet ? '' : ' against Bitcoin mainnet difficulty';

  let effectiveRate;
  let tooltip;
  if (liveRoomRate > 0) {
    effectiveRate = liveRoomRate;
    tooltip = isSolo
      ? `Solo odds per ${roundMins}m at ${fmt.rate(effectiveRate)} (100% reward)${diffNote}`
      : `Live ${roundMins}-min round odds at ${fmt.rate(effectiveRate)} (${count} in room)${diffNote}`;
  } else {
    const othersCount = isSolo ? 0 : Math.max(0, count - 1);
    effectiveRate = myRate + othersCount * 500_000;
    tooltip = isSolo
      ? `Est. solo odds per ${roundMins}m at ~${fmt.rate(effectiveRate)} (100% reward)${diffNote}`
      : `Est. ${roundMins}-min round odds for ${count} ${count === 1 ? 'miner' : 'miners'} (~${fmt.rate(effectiveRate)})${diffNote}`;
  }
  els.roomOdds.textContent = fmt.odds(expectedHashes, effectiveRate * roundSecs);
  els.roomOdds.title = tooltip;
}

function computePreviewSplit(totalSatsStr, n = 1) {
  try {
    const total = BigInt(totalSatsStr);
    const share = total / BigInt(n);
    const rem = total - share * BigInt(n);
    return {
      participants: n,
      shares: n,
      totalSats: total.toString(),
      shareSats: share.toString(),
      remainderSats: rem.toString(),
    };
  } catch {
    return null;
  }
}

function formatMinerSources({ browserCount = 0, stratumCount = 0, isAsic = false } = {}) {
  const parts = [];
  if (browserCount > 0) parts.push(browserCount > 1 ? `BROWSER ×${browserCount}` : 'BROWSER');
  if (stratumCount > 0) {
    const ext = isAsic ? 'ASIC' : 'STRATUM';
    parts.push(stratumCount > 1 ? `${ext} ×${stratumCount}` : ext);
  } else if (isAsic) {
    parts.push('ASIC');
  }
  return parts.join(' + ');
}

function slotInfoAt(display, active, idx) {
  if (!display || idx < 0 || idx >= (display.participants?.length || 0)) return null;
  const p = display.participants[idx];
  const isYou = Boolean(myAddress && p.address === myAddress);
  const mining = display.phase === 'mining';
  let browserRate = p.browserRate || 0;
  let browserCount = p.browserCount || 0;
  const stratumRate = p.stratumRate || 0;
  const stratumCount = p.stratumCount || 0;

  if (isYou && active?.id === display.id) {
    const localBrowser = lastMinerStats.running && !lastMinerStats.paused ? lastMinerStats.hashrate : 0;
    const serverBrowserCount = browserCount;
    const otherBrowser = localBrowser > 0 && serverBrowserCount <= 1
      ? 0
      : Math.max(0, browserRate - (lastMinerStats.lastReportedRate || 0));
    browserRate = localBrowser + otherBrowser;
    browserCount = localBrowser > 0
      ? Math.max(1, serverBrowserCount)
      : (otherBrowser > 0 ? Math.max(1, serverBrowserCount - (lastMinerStats.lastReportedRate > 0 ? 1 : 0)) : 0);
  }

  const rate = (isYou && active?.id === display.id)
    ? (browserRate + stratumRate || (p.hashrate || 0))
    : (p.hashrate || 0);
  const isAsic = Boolean(p.isAsic) || rate >= ASIC_THRESHOLD_HPS;
  return {
    address: p.address,
    type: p.type,
    rate,
    browserRate,
    stratumRate,
    browserCount,
    stratumCount,
    isYou,
    isAsic,
    mining,
  };
}

function updateSlotTooltip() {
  const tip = els.slotTooltip;
  if (!tip) return;
  if (hoveredSlotIndex < 0 || !state) {
    tip.hidden = true;
    return;
  }
  const { active, solo, display } = myRooms();
  const myActive = prefs.mode === 'solo' ? solo : active;
  const info = slotInfoAt(display, myActive, hoveredSlotIndex);
  const cell = els.slots.children[hoveredSlotIndex];
  if (!info || !cell) {
    tip.hidden = true;
    return;
  }

  tip.textContent = '';
  tip.classList.toggle('asic', info.isAsic);
  const head = document.createElement('div');
  head.className = 'slot-tooltip-head';
  const addrSpan = document.createElement('span');
  addrSpan.textContent = `${fmt.shortAddr(info.address)}${info.isYou ? ' (YOU)' : ''}`;
  head.appendChild(addrSpan);
  const sourceLabel = info.mining ? formatMinerSources(info) : '';
  if (sourceLabel) {
    const tag = document.createElement('span');
    tag.className = info.isAsic ? 'slot-asic-tag' : 'slot-source-tag';
    tag.textContent = sourceLabel;
    head.appendChild(tag);
  }
  const rateDiv = document.createElement('div');
  rateDiv.className = 'slot-tooltip-rate';
  rateDiv.textContent = info.mining ? fmt.rate(info.rate) : 'Waiting for round';
  tip.append(head, rateDiv);

  if (info.mining && (info.browserCount > 0 && info.stratumCount > 0 || info.browserCount > 1 || info.stratumCount > 1)) {
    const parts = [];
    if (info.browserCount > 0) parts.push(`Browser${info.browserCount > 1 ? ` ×${info.browserCount}` : ''} ${fmt.rate(info.browserRate)}`);
    if (info.stratumCount > 0) parts.push(`${info.isAsic ? 'ASIC' : 'Stratum'}${info.stratumCount > 1 ? ` ×${info.stratumCount}` : ''} ${fmt.rate(info.stratumRate)}`);
    if (parts.length) {
      const sub = document.createElement('div');
      sub.className = 'slot-tooltip-breakdown';
      sub.textContent = parts.join(' · ');
      tip.appendChild(sub);
    }
  }

  tip.hidden = false;
  const cr = cell.getBoundingClientRect();
  const tr = tip.getBoundingClientRect();
  const maxRight = Math.max(8, window.innerWidth - 36);
  const left = Math.max(8, Math.min(maxRight - tr.width, cr.left + cr.width / 2 - tr.width / 2));
  const top = cr.top - tr.height - 8 >= 8 ? cr.top - tr.height - 8 : cr.bottom + 8;
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function ensureSlotGrid(cap) {
  if (els.slots.children.length === cap) return;
  els.slots.textContent = '';
  for (let i = 0; i < cap; i++) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = 'slot';
    cell.disabled = true;
    cell.tabIndex = -1;
    cell.addEventListener('pointerenter', () => {
      if (!cell.classList.contains('filled')) return;
      hoveredSlotIndex = i;
      updateSlotTooltip();
    });
    cell.addEventListener('pointerleave', () => {
      if (hoveredSlotIndex === i) {
        hoveredSlotIndex = -1;
        updateSlotTooltip();
      }
    });
    cell.addEventListener('focus', () => {
      if (!cell.classList.contains('filled')) return;
      hoveredSlotIndex = i;
      updateSlotTooltip();
    });
    cell.addEventListener('blur', () => {
      if (hoveredSlotIndex === i) {
        hoveredSlotIndex = -1;
        updateSlotTooltip();
      }
    });
    els.slots.appendChild(cell);
  }
}

function renderSideIndicator() {
  if (!state) return;
  const { active, waiting, solo, display } = myRooms();
  const isSolo = prefs.mode === 'solo';
  const myActive = isSolo ? solo : active;
  const cap = isSolo ? 1 : state.capacity;
  const count = display?.count || 0;
  const roomNum = display?.roomNumber || 1;
  const phaseLabel = isSolo
    ? (solo ? 'MINING' : 'READY')
    : (display?.phase === 'mining' ? 'MINING' : 'WAITING');

  els.slotCount.textContent = String(count);
  els.slotCap.textContent = String(cap);
  els.inBlockLabel.textContent = isSolo ? `SOLO · ${phaseLabel}` : `ROOM #${roomNum} · ${phaseLabel}`;
  els.roomLabelDrawer.textContent = isSolo ? 'SOLO MODE' : `ROOM #${roomNum}`;

  ensureSlotGrid(cap);
  for (let i = 0; i < cap; i++) {
    const cell = els.slots.children[i];
    const info = i < count ? slotInfoAt(display, myActive, i) : null;
    if (info) {
      cell.className = `slot filled${info.isYou ? ' you' : ''}${info.isAsic ? ' asic' : ''}`;
      cell.disabled = false;
      cell.tabIndex = 0;
      cell.setAttribute(
        'aria-label',
        `${info.address}${info.isYou ? ' (You)' : ''}${info.isAsic ? ' ASIC' : ''}: ${info.mining ? fmt.rate(info.rate) : 'Waiting'}`,
      );
    } else {
      cell.className = 'slot';
      cell.disabled = true;
      cell.tabIndex = -1;
      cell.removeAttribute('aria-label');
      if (hoveredSlotIndex === i) hoveredSlotIndex = -1;
    }
  }
  updateSlotTooltip();

  els.roundPhase.textContent = isSolo
    ? (solo ? 'MINING' : 'SOLO')
    : (active ? 'MINING' : waiting ? 'WAITING' : 'NEXT');
  els.sideTimerLabel.textContent = isSolo ? 'MODE' : (active ? 'ROUND ENDS' : 'STARTS IN');
  renderTimer();

  const split = display?.split || (state.network ? computePreviewSplit(state.network.coinbaseValueSats, isSolo ? 1 : Math.max(1, count)) : null);
  if (split) {
    const pct = (1 / Math.max(1, split.participants)) * 100;
    els.splitFrac.textContent = `${pct >= 10 ? pct.toFixed(pct === 100 ? 0 : 1) : pct.toFixed(2)}%`;
    els.splitFrac.title = isSolo
      ? 'Your share: 100% solo payout (0% site fee)'
      : `Your share: 1 / ${split.participants} (100% to miners · 0% site fee)`;
    const btcText = fmt.btc(split.shareSats, 4);
    const usdText = els.fiatToggle.checked && btcUsdPrice ? ` (${fmt.usd(split.shareSats, btcUsdPrice)})` : '';
    els.splitShare.textContent = `· ${btcText}${usdText}`;
  } else {
    els.splitFrac.textContent = '—';
    els.splitFrac.title = '';
    els.splitShare.textContent = '';
  }

  const miningRooms = state.siteStats?.miningRooms ?? (state.activeRooms?.length || 0);
  const miningUsers = state.siteStats?.miningUsers ?? (state.activeRooms?.reduce((sum, r) => sum + (r.count || 0), 0) || 0);
  const blocksCount = state.blocksFoundTotal ?? state.siteStats?.blocksFound ?? (state.blocksFound?.length || 0);
  els.roomsCount.textContent = String(miningRooms);
  if (els.minersCount) els.minersCount.textContent = String(miningUsers);
  if (els.lbMiningRooms) els.lbMiningRooms.textContent = String(miningRooms);
  if (els.lbMiningUsers) els.lbMiningUsers.textContent = String(miningUsers);
  if (els.lbBlocksFound) els.lbBlocksFound.textContent = String(blocksCount);
  els.netHeight.textContent = state.network ? `#${state.network.height.toLocaleString()}` : '—';
  const qCount = state.queue?.count || 0;
  els.queueCount.textContent = String(qCount);
  els.queueCountDrawer.textContent = String(qCount);
  renderMyBlocks();
  renderOdds();
}

function renderMyBlocks() {
  if (!els.myBlocksCount) return;
  const isSolo = prefs.mode === 'solo';
  const { active, solo, display } = myRooms();
  const roomBlocks = isSolo ? (solo?.blocks || []) : (active?.blocks || display?.blocks || []);
  const addr = myAddress || els.address.value.trim();

  if (els.sideBlocksLabel) {
    els.sideBlocksLabel.textContent = isSolo ? 'YOUR BLOCKS' : 'GROUP BLOCKS';
  }

  const summary = fmt.summarizeUserBlocks({
    blocksFound: state?.blocksFound || [],
    roomBlocks,
    address: addr,
  });

  if (prevMyBlocksCount !== null && addr === prevMyBlocksAddr && summary.count > prevMyBlocksCount && summary.latestKey && summary.latestKey !== lastFlashedBlockKey) {
    lastFlashedBlockKey = summary.latestKey;
    flashMyBlocksRow();
  }
  prevMyBlocksCount = summary.count;
  prevMyBlocksAddr = addr;

  if (summary.count === 0) {
    els.myBlocksCount.textContent = '0';
    els.myBlocksCount.classList.remove('has-blocks');
    els.myBlocksCount.removeAttribute('role');
    els.myBlocksCount.removeAttribute('tabindex');
    els.myBlocksCount.title = addr
      ? (isSolo
          ? `No blocks found yet for ${fmt.shortAddr(addr)} (tracks solo & shared payouts)`
          : `No blocks found yet by ${fmt.shortAddr(addr)} or your current room`)
      : 'Enter your Bitcoin address to track blocks found by you or your group';
    return;
  }

  const earnedSats = BigInt(summary.earnedSats || '0');
  const btcPart = earnedSats > 0n ? fmt.btc(summary.earnedSats, 4) : '';
  els.myBlocksCount.textContent = btcPart ? `${summary.count} · ${btcPart}` : String(summary.count);
  els.myBlocksCount.classList.add('has-blocks');
  els.myBlocksCount.setAttribute('role', 'button');
  els.myBlocksCount.setAttribute('tabindex', '0');

  const usdPart = earnedSats > 0n && els.fiatToggle.checked && btcUsdPrice
    ? ` (${fmt.usd(summary.earnedSats, btcUsdPrice)})`
    : '';
  const directNote = summary.directCount > 0 ? ` (${summary.directCount} found directly by you)` : '';
  const fullBtc = earnedSats > 0n ? ` — ${fmt.btc(summary.earnedSats)}${usdPart}` : '';
  els.myBlocksCount.title = `${summary.count} ${summary.count === 1 ? 'block' : 'blocks'} credited to you/your room${directNote}${fullBtc} — click to view in Blocks Found`;
}

function renderTipAge(serverNow) {
  if (!els.tipAge) return;
  const tipAt = state?.network?.tipUpdatedAt;
  if (!Number.isFinite(tipAt) || tipAt <= 0) {
    els.tipAge.textContent = '—';
    els.tipAge.title = '';
    return;
  }
  els.tipAge.textContent = fmt.elapsed(Math.max(0, serverNow - tipAt));
  const d = new Date(tipAt);
  els.tipAge.title = `Tip last updated at ${d.toLocaleTimeString()} (${d.toLocaleString()})`;
}

function renderBannerAndTimer() {
  if (!state) return;
  const { active, waiting, solo } = myRooms();
  const isSolo = prefs.mode === 'solo';
  const serverNow = Date.now() + clockOffset;
  renderTipAge(serverNow);
  const nextRem = fmt.clock(Math.max(0, (state.nextRoundAt || serverNow) - serverNow));

  if (isSolo) {
    els.bannerLabel.textContent = 'SOLO MINING';
    els.bannerCountdown.textContent = solo ? 'LIVE' : 'INSTANT';
    els.bannerCta.textContent = solo
      ? '100% REWARD TO YOU · UPDATES ONLY WHEN NEW BITCOIN BLOCK ARRIVES'
      : '100% YOURS · ENTER ADDRESS & CLICK MINE SOLO (NO WAIT)';
    els.countdown.textContent = 'CONTINUOUS';
    els.countdown.title = 'Stays locked on the current block until the Bitcoin network mines the next block.';
    return;
  }
  els.countdown.title = '';

  els.bannerCountdown.textContent = nextRem;

  if (active) {
    const endRem = fmt.clock(Math.max(0, active.endsAt - serverNow));
    els.countdown.textContent = endRem;
    els.bannerLabel.textContent = `MINING ROOM #${active.roomNumber} · NEXT ROUND IN`;
    els.bannerCta.textContent = waiting
      ? `QUEUED IN ROOM #${waiting.roomNumber} (${waiting.count}/${state.capacity}) FOR NEXT ROUND`
      : 'WAIT FOR NEXT ROUND OR STOP MINING';
  } else {
    els.countdown.textContent = nextRem;
    els.bannerLabel.textContent = 'NEXT ROUND STARTS IN';
    if (waiting) {
      els.bannerCta.textContent = `ROOM #${waiting.roomNumber} (${waiting.count}/${state.capacity}) · STARTS AUTOMATICALLY AT 00:00`;
    } else {
      els.bannerCta.textContent = 'ENTER ADDRESS & CLICK JOIN BEFORE 00:00';
    }
  }
}

function renderTimer() {
  renderBannerAndTimer();
  miniWidget?.update(buildWidgetSnapshot());
}

function renderList(ol, items) {
  ol.textContent = '';
  if (!items || !items.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'None';
    ol.appendChild(li);
    return;
  }
  for (const p of items) {
    const li = document.createElement('li');
    const ratePart = p.hashrate > 0 || p.isAsic ? ` · ${fmt.rate(p.hashrate || 0)}` : '';
    const srcLabel = formatMinerSources(p);
    const srcPart = srcLabel ? ` [${srcLabel}]` : '';
    li.textContent = `${fmt.shortAddr(p.address)} (${p.type})${ratePart}${srcPart}`;
    li.title = p.address;
    if (myAddress && p.address === myAddress) li.classList.add('you');
    ol.appendChild(li);
  }
}

function blockExplorerUrl(chain, hash) {
  if (!hash) return null;
  if (chain === 'mainnet') return `https://mempool.space/block/${hash}`;
  if (chain === 'signet') return `https://mempool.space/signet/block/${hash}`;
  if (chain === 'testnet' || chain === 'testnet4') return `https://mempool.space/testnet4/block/${hash}`;
  return null;
}

function formatBlockTime(at) {
  if (!at || !Number.isFinite(Number(at))) return { text: '—', title: '' };
  const d = new Date(Number(at));
  return {
    text: d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    title: d.toISOString(),
  };
}

function renderBlocks(blocks) {
  els.blocks.textContent = '';
  if (!blocks || !blocks.length) {
    const span = document.createElement('span');
    span.className = 'muted';
    span.textContent = 'None';
    els.blocks.appendChild(span);
    return;
  }
  for (const b of blocks) {
    const details = document.createElement('details');
    details.className = 'block';
    const summary = document.createElement('summary');
    const finderPart = b.finder ? ` · found by ${fmt.shortAddr(b.finder)}` : '';
    const earnedPart = b.totalSats && b.totalSats !== '0' ? fmt.btc(b.totalSats) : fmt.btc(b.shareSats);
    const roomLabel = b.solo ? 'Solo (100%)' : `Room #${b.roomNumber || 1} (${b.participants} users)`;
    summary.textContent = `#${b.height} · ${earnedPart} · ${roomLabel}${finderPart}`;
    details.appendChild(summary);
    if (Array.isArray(b.payouts)) {
      const ul = document.createElement('ul');
      for (const out of b.payouts) {
        const li = document.createElement('li');
        li.textContent = `${out.role}: ${out.address} → ${fmt.btc(out.sats)}`;
        ul.appendChild(li);
      }
      details.appendChild(ul);
    }
    els.blocks.appendChild(details);
  }
}

let prevMyBlocksCount = null;
let prevMyBlocksAddr = '';
let lastFlashedBlockKey = null;
let blockFlashTimer = null;
let blockFlashCleanup = null;
function flashMyBlocksRow() {
  miniWidget?.flashBlock?.();
  const target = els.myBlocksRow;
  if (!target) return;
  if (blockFlashCleanup) blockFlashCleanup();
  void target.offsetWidth;
  target.classList.add('flash-block');
  const cleanup = (e) => {
    if (e && e.target !== target && e.animationName !== 'block-found-flash-overlay') return;
    clearTimeout(blockFlashTimer);
    target.classList.remove('flash-block');
    target.removeEventListener('animationend', cleanup);
    if (blockFlashCleanup === cleanup) blockFlashCleanup = null;
  };
  blockFlashCleanup = cleanup;
  target.addEventListener('animationend', cleanup);
  blockFlashTimer = setTimeout(() => cleanup(), 5800);
}

function renderBlocksHistory(blocks, totalCount, totalEarnedSats) {
  const count = Number.isInteger(totalCount) ? totalCount : (blocks?.length || 0);
  const earned = totalEarnedSats ?? String((blocks || []).reduce((acc, b) => acc + BigInt(b.totalSats || 0), 0n));
  if (els.blocksTotalCount) {
    els.blocksTotalCount.textContent = count.toLocaleString();
    els.blocksTotalCount.classList.toggle('has-blocks', count > 0);
  }
  if (els.blocksTotalBtc) {
    const btcStr = Number(earned) === 0 ? '0 BTC' : fmt.btc(earned);
    const usdStr = els.fiatToggle.checked && btcUsdPrice && Number(earned) > 0 ? ` (${fmt.usd(earned, btcUsdPrice)})` : '';
    els.blocksTotalBtc.textContent = `${btcStr}${usdStr}`;
  }

  const body = els.blocksHistoryBody;
  if (!body) return;
  body.textContent = '';
  if (!blocks || !blocks.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'muted lb-empty';
    td.textContent = 'No blocks found yet — first winning block will be recorded here permanently.';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }

  for (const b of blocks) {
    const tr = document.createElement('tr');
    const isYou = Boolean(myAddress && ((b.finder && b.finder === myAddress)
      || (Array.isArray(b.payouts) && b.payouts.some((p) => p.address === myAddress))));
    if (isYou) tr.className = 'you';

    const blockTd = document.createElement('th');
    blockTd.scope = 'row';
    const heightText = b.height ? `#${b.height.toLocaleString()}` : '—';
    const url = blockExplorerUrl(state?.chain, b.hash);
    if (url) {
      const a = document.createElement('a');
      a.className = 'block-link';
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = heightText;
      a.title = `View block ${b.hash} on mempool.space`;
      blockTd.appendChild(a);
    } else {
      blockTd.textContent = heightText;
    }

    const hashTd = document.createElement('td');
    const hashCode = document.createElement('code');
    hashCode.className = 'lb-hash';
    hashCode.title = b.hash;
    setLeadingZeroHash(hashCode, b.hash ? `${b.hash.slice(0, 18)}…` : '—');
    hashTd.appendChild(hashCode);

    const finderTd = document.createElement('td');
    if (b.finder) {
      const youTag = myAddress && b.finder === myAddress ? ' ←' : '';
      finderTd.textContent = `${fmt.shortAddr(b.finder)}${youTag}`;
      finderTd.title = b.finder;
    } else {
      finderTd.textContent = `Room #${b.roomNumber || 1}`;
      finderTd.title = 'Finder address unavailable';
    }

    const earnedTd = document.createElement('td');
    earnedTd.className = 'lb-earned';
    const earnedSats = b.totalSats && b.totalSats !== '0' ? b.totalSats : b.shareSats;
    const earnedUsd = els.fiatToggle.checked && btcUsdPrice ? ` (${fmt.usd(earnedSats, btcUsdPrice)})` : '';
    earnedTd.textContent = `${fmt.btc(earnedSats, 4)}${earnedUsd}`;
    earnedTd.title = fmt.btc(earnedSats);

    const splitTd = document.createElement('td');
    const nUsers = b.participants || 1;
    splitTd.textContent = b.solo
      ? `SOLO (100%) · ${fmt.btc(b.shareSats, 4)}`
      : `${nUsers} ${nUsers === 1 ? 'miner' : 'miners'} · ${fmt.btc(b.shareSats, 4)} ea`;
    splitTd.title = b.solo
      ? `100% solo payout (${fmt.btc(b.shareSats)})`
      : `100% split across ${nUsers} ${nUsers === 1 ? 'participant' : 'participants'} (${fmt.btc(b.shareSats)} each)`;

    const timeTd = document.createElement('td');
    const t = formatBlockTime(b.at);
    timeTd.textContent = t.text;
    if (t.title) timeTd.title = t.title;

    tr.append(blockTd, hashTd, finderTd, earnedTd, splitTd, timeTd);
    body.appendChild(tr);
  }
}

function renderLeaderboard(entries) {
  const body = els.leaderboardBody;
  if (!body) return;
  body.textContent = '';
  if (!entries || !entries.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'muted lb-empty';
    td.textContent = 'No hashes recorded yet — join a room to claim #1.';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  entries.forEach((e, idx) => {
    const tr = document.createElement('tr');
    const isYou = Boolean(myAddress && e.address && e.address === myAddress);
    if (isYou) tr.className = 'you';

    const rank = document.createElement('th');
    rank.scope = 'row';
    rank.textContent = `#${idx + 1}`;

    const bits = document.createElement('td');
    bits.className = 'lb-bits';
    bits.textContent = `${e.zeros}b`;

    const hashTd = document.createElement('td');
    const hashCode = document.createElement('code');
    hashCode.className = 'lb-hash';
    hashCode.title = e.hash;
    setLeadingZeroHash(hashCode, `${e.hash.slice(0, 18)}…`);
    hashTd.appendChild(hashCode);

    const rateTd = document.createElement('td');
    rateTd.className = 'lb-rate';
    rateTd.textContent = e.hashrate > 0 ? fmt.rate(e.hashrate) : '—';

    const addrTd = document.createElement('td');
    if (e.address) {
      addrTd.textContent = `${fmt.shortAddr(e.address)}${isYou ? ' ←' : ''}`;
      addrTd.title = e.address;
    } else {
      addrTd.textContent = '—';
    }

    const heightTd = document.createElement('td');
    heightTd.textContent = e.height ? `#${e.height.toLocaleString()}` : '—';

    tr.append(rank, bits, hashTd, rateTd, addrTd, heightTd);
    body.appendChild(tr);
  });
}

function renderGroupHashrateLeaderboard(entries) {
  const body = els.groupHashrateLeaderboardBody;
  if (!body) return;
  body.textContent = '';
  if (!entries || !entries.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted lb-empty';
    td.textContent = 'No active rooms yet.';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  entries.forEach((e, idx) => {
    const tr = document.createElement('tr');
    const isYourRoom = Boolean(
      myAddress && state?.activeRooms?.some((r) => r.roomNumber === e.roomNumber && r.participants?.some((p) => p.address === myAddress)),
    );
    if (isYourRoom) tr.classList.add('you');
    if (e.hasAsic) tr.classList.add('lb-asic-row');

    const rank = document.createElement('th');
    rank.scope = 'row';
    rank.textContent = `#${idx + 1}`;

    const rateTd = document.createElement('td');
    rateTd.className = 'lb-rate';
    rateTd.textContent = fmt.rate(e.hashrate || 0);
    if (e.hasAsic) {
      const badge = document.createElement('span');
      badge.className = 'slot-asic-tag lb-asic-badge';
      badge.textContent = 'ASIC';
      rateTd.appendChild(badge);
    }

    const roomTd = document.createElement('td');
    roomTd.textContent = `Room #${e.roomNumber || 1}${isYourRoom ? ' ←' : ''}`;

    const minersTd = document.createElement('td');
    minersTd.textContent = `${e.participants || 0} / ${e.capacity || state?.capacity || 15}`;

    tr.append(rank, rateTd, roomTd, minersTd);
    body.appendChild(tr);
  });
}

function renderHashrateLeaderboard(entries) {
  const body = els.hashrateLeaderboardBody;
  if (!body) return;
  body.textContent = '';
  if (!entries || !entries.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'muted lb-empty';
    td.textContent = 'No active miners yet.';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  entries.forEach((e, idx) => {
    const tr = document.createElement('tr');
    const isYou = Boolean(myAddress && e.address && e.address === myAddress);
    if (isYou) tr.classList.add('you');
    if (e.isAsic) tr.classList.add('lb-asic-row');

    const rank = document.createElement('th');
    rank.scope = 'row';
    rank.textContent = `#${idx + 1}`;

    const rateTd = document.createElement('td');
    rateTd.className = 'lb-rate';
    rateTd.textContent = fmt.rate(e.hashrate || 0);
    if (e.isAsic) {
      const badge = document.createElement('span');
      badge.className = 'slot-asic-tag lb-asic-badge';
      badge.textContent = 'ASIC';
      rateTd.appendChild(badge);
    }

    const addrTd = document.createElement('td');
    addrTd.textContent = `${fmt.shortAddr(e.address)}${isYou ? ' ←' : ''}`;
    addrTd.title = e.address;

    const roomTd = document.createElement('td');
    if (e.solo) {
      const badge = document.createElement('span');
      badge.className = 'lb-solo-badge';
      badge.textContent = 'SOLO';
      roomTd.appendChild(badge);
    } else {
      roomTd.textContent = `#${e.roomNumber || 1}`;
    }

    tr.append(rank, rateTd, addrTd, roomTd);
    body.appendChild(tr);
  });
}

function txExplorerUrl(chain, txid) {
  if (!txid) return null;
  if (chain === 'mainnet') return `https://mempool.space/tx/${txid}`;
  if (chain === 'signet') return `https://mempool.space/signet/tx/${txid}`;
  if (chain === 'testnet' || chain === 'testnet4') return `https://mempool.space/testnet4/tx/${txid}`;
  return null;
}

function renderTxEntryList(entries, { isInput, totalCount, isCoinbase }) {
  const wrap = document.createElement('div');
  wrap.className = 'tx-side';
  const title = document.createElement('div');
  title.className = 'tx-side-title';
  title.textContent = isInput ? `FROM (${totalCount})` : `TO (${totalCount})`;
  wrap.appendChild(title);

  if (!entries || !entries.length) {
    const empty = document.createElement('div');
    empty.className = 'tx-more-note';
    empty.textContent = '—';
    wrap.appendChild(empty);
    return wrap;
  }

  for (const e of entries) {
    const row = document.createElement('div');
    const isYou = Boolean(myAddress && e.address && e.address === myAddress);
    const isOpRet = e.type === 'op_return';
    row.className = `tx-entry${isYou ? ' you' : ''}${isOpRet ? ' tx-opret' : ''}`;

    const addrSpan = document.createElement('span');
    addrSpan.className = 'tx-entry-addr';
    if (isInput && (isCoinbase || e.coinbase)) {
      addrSpan.textContent = e.label || 'Block Subsidy + Fees';
    } else if (e.address) {
      addrSpan.textContent = `${fmt.shortAddr(e.address)}${isYou ? ' ←' : ''}`;
      addrSpan.title = e.address;
    } else if (e.label) {
      addrSpan.textContent = e.label;
      addrSpan.title = e.label;
    } else if (e.prevTxid) {
      addrSpan.textContent = `${e.prevTxid.slice(0, 12)}…:${e.vout}`;
      addrSpan.title = `${e.prevTxid}:${e.vout}`;
    } else {
      addrSpan.textContent = 'Unknown script';
    }

    const valSpan = document.createElement('span');
    valSpan.className = 'tx-entry-val';
    if (e.valueSats !== null && e.valueSats !== undefined) {
      const btcText = fmt.btc(e.valueSats, 4);
      const usdText = els.fiatToggle.checked && btcUsdPrice ? ` (${fmt.usd(e.valueSats, btcUsdPrice)})` : '';
      valSpan.textContent = `${btcText}${usdText}`;
      valSpan.title = fmt.btc(e.valueSats);
    } else {
      valSpan.textContent = '—';
    }

    row.append(addrSpan, valSpan);
    wrap.appendChild(row);
  }

  if (totalCount > entries.length) {
    const more = document.createElement('div');
    more.className = 'tx-more-note';
    more.textContent = `+${totalCount - entries.length} more`;
    wrap.appendChild(more);
  }
  return wrap;
}

function renderTransactions() {
  if (!els.txList) return;
  const data = txView.data;
  const items = txView.items;
  els.txList.textContent = '';

  if (txView.loading && !items.length) {
    els.txSummary.textContent = 'Loading transactions & resolving sender inputs…';
    if (els.txFooter) els.txFooter.hidden = true;
    return;
  }
  if (!data) {
    els.txSummary.textContent = 'Open to inspect live transactions in this candidate block.';
    if (els.txFooter) els.txFooter.hidden = true;
    return;
  }

  const feeStr = fmt.btc(data.feesSats || 0, 5);
  const usdFee = els.fiatToggle.checked && btcUsdPrice ? ` (${fmt.usd(data.feesSats || 0, btcUsdPrice)})` : '';
  const roomNote = data.solo ? ' · Solo (100%)' : (data.roomNumber ? ` · Room #${data.roomNumber}` : '');
  els.txSummary.textContent = `Block #${data.height}${roomNote} · ${items.length} of ${data.totalCount} txs · Fees ${feeStr}${usdFee}`;

  for (const tx of items) {
    const card = document.createElement('div');
    card.className = `tx-card${tx.isCoinbase ? ' coinbase' : ''}`;

    const head = document.createElement('div');
    head.className = 'tx-card-head';

    const idWrap = document.createElement('div');
    idWrap.className = 'tx-card-id';
    const idxSpan = document.createElement('span');
    idxSpan.textContent = `#${tx.index}`;
    idWrap.appendChild(idxSpan);

    if (tx.isCoinbase) {
      const badge = document.createElement('span');
      badge.className = 'tx-badge';
      badge.textContent = 'COINBASE';
      idWrap.appendChild(badge);
    }

    if (tx.txid) {
      const url = tx.isCoinbase ? null : txExplorerUrl(state?.chain, tx.txid);
      if (url) {
        const a = document.createElement('a');
        a.className = 'block-link';
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = `${tx.txid.slice(0, 14)}…`;
        a.title = tx.txid;
        idWrap.appendChild(a);
      } else {
        const code = document.createElement('code');
        code.textContent = `${tx.txid.slice(0, 14)}…`;
        code.title = tx.txid;
        idWrap.appendChild(code);
      }
    } else if (tx.isCoinbase) {
      const pending = document.createElement('span');
      pending.className = 'muted';
      pending.textContent = 'preview';
      idWrap.appendChild(pending);
    }

    const meta = document.createElement('div');
    meta.className = 'tx-card-meta';
    if (tx.vsize) {
      const vs = document.createElement('span');
      vs.textContent = `${tx.vsize} vB`;
      meta.appendChild(vs);
    }
    if (!tx.isCoinbase) {
      const feeEl = document.createElement('span');
      feeEl.textContent = `fee ${Number(tx.feeSats || 0).toLocaleString()} sat`;
      meta.appendChild(feeEl);
    }
    const totEl = document.createElement('span');
    totEl.textContent = fmt.btc(tx.totalOutSats || 0, 4);
    meta.appendChild(totEl);

    head.append(idWrap, meta);

    const flow = document.createElement('div');
    flow.className = 'tx-flow';
    const fromEl = renderTxEntryList(tx.inputs, { isInput: true, totalCount: tx.inputCount, isCoinbase: tx.isCoinbase });
    const arrow = document.createElement('div');
    arrow.className = 'tx-arrow';
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '→';
    const toEl = renderTxEntryList(tx.outputs, { isInput: false, totalCount: tx.outputCount, isCoinbase: tx.isCoinbase });
    flow.append(fromEl, arrow, toEl);

    card.append(head, flow);
    els.txList.appendChild(card);
  }

  if (els.txFooter && els.txMoreBtn) {
    els.txFooter.hidden = !data.hasMore;
    if (data.hasMore) {
      els.txMoreBtn.textContent = `LOAD MORE (${items.length} / ${data.totalCount})`;
      els.txMoreBtn.disabled = txView.loading;
    }
  }
}

function computeTxViewKey(mode, roomId, height) {
  return `${mode || 'room'}:${roomId || ''}:${height || ''}`;
}

async function loadTransactions({ append = false } = {}) {
  if (txView.loading) return;
  const { active, solo } = myRooms();
  const refRoom = prefs.mode === 'solo' ? solo : (active || state?.activeRooms?.[0] || null);
  const roomId = refRoom?.id || '';
  const offset = append ? txView.items.length : 0;
  txView.loading = true;
  if (append && els.txMoreBtn) {
    els.txMoreBtn.disabled = true;
    els.txMoreBtn.textContent = 'LOADING…';
  }
  if (!append) renderTransactions();
  try {
    const qs = new URLSearchParams({ offset: String(offset), limit: '25' });
    if (roomId) qs.set('roomId', roomId);
    const res = await fetch(`/api/transactions?${qs.toString()}`, { cache: 'no-store' });
    if (res.status === 204) {
      txView.data = null;
      txView.items = [];
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const payload = await res.json();
    txView.key = computeTxViewKey(prefs.mode, roomId, payload.height);
    txView.data = payload;
    txView.items = append ? [...txView.items, ...(payload.txs || [])] : (payload.txs || []);
  } catch (err) {
    els.txSummary.textContent = `Failed to load transactions (${err.message})`;
  } finally {
    txView.loading = false;
    renderTransactions();
  }
}

function renderStratumBox() {
  const container = els.stratumDrawer || els.stratumBox;
  if (!container || !state) return;
  const st = state.stratum;
  if (!st || !st.enabled) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const host = st.publicHost || window.location.hostname || '127.0.0.1';
  const url = `stratum+tcp://${host}:${st.port}`;
  const typed = els.address.value.trim();
  const baseUser = typed || myAddress || '<your-btc-address>';
  const user = prefs.mode === 'solo' ? `${baseUser}.solo` : baseUser;
  els.stratumUrl.textContent = url;
  els.stratumUser.textContent = user;
  if (els.stratumHostOnly) els.stratumHostOnly.textContent = host;
  if (els.stratumPortOnly) els.stratumPortOnly.textContent = String(st.port);
  if (els.stratumCpuminerCmd) els.stratumCpuminerCmd.textContent = `cpuminer -a sha256d -o ${url} -u ${user} -p x`;
  if (els.stratumRigs) {
    els.stratumRigs.textContent = st.connectedMiners > 0 ? `(${st.connectedMiners} connected)` : '';
  }
}

function bindStratumCopy(btn, getter) {
  let timer = null;
  btn?.addEventListener('click', async () => {
    const val = getter();
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      const prev = btn.textContent;
      btn.textContent = 'COPIED';
      clearTimeout(timer);
      timer = setTimeout(() => { btn.textContent = prev || 'COPY'; }, 1400);
    } catch { /* ignore clipboard errors */ }
  });
}
bindStratumCopy(els.stratumCopyUrl, () => els.stratumUrl?.textContent || '');
bindStratumCopy(els.stratumCopyUser, () => els.stratumUser?.textContent || '');
bindStratumCopy(els.stratumCopyCmd, () => els.stratumCpuminerCmd?.textContent || '');

function render() {
  if (!state) return;

  els.chainBadge.textContent = state.chain;

  const nodeLabel = els.nodeStatus.querySelector('span');
  if (!sseConnected) {
    els.nodeStatus.className = 'node-status down';
    nodeLabel.textContent = 'reconnecting…';
  } else if (state.node?.chainMismatch) {
    els.nodeStatus.className = 'node-status down';
    nodeLabel.textContent = 'chain mismatch';
    els.nodeStatus.title = state.node.chainMismatch;
  } else if (state.node?.ibd) {
    els.nodeStatus.className = 'node-status syncing';
    const pct = state.node.progress !== null ? ` ${(state.node.progress * 100).toFixed(1)}%` : '';
    nodeLabel.textContent = `syncing${pct}`;
  } else if (state.node?.ok) {
    els.nodeStatus.className = 'node-status ok';
    nodeLabel.textContent = 'bitcoind';
  } else {
    els.nodeStatus.className = 'node-status down';
    nodeLabel.textContent = 'node offline';
    els.nodeStatus.title = state.node?.error || 'bitcoind unreachable';
  }

  els.address.placeholder = state.chain === 'mainnet'
    ? 'bc1q… (self-custody)'
    : state.chain === 'regtest'
      ? 'bcrt1q… (self-custody)'
      : 'tb1q… (self-custody)';

  const { display } = myRooms();
  renderBtcPrice();
  renderSideIndicator();
  renderHeaderVisualizer();
  renderMinerUI();
  renderList(els.participants, display?.participants || []);
  renderList(els.queueList, state.queue?.participants || []);
  renderBlocks(state.blocksFound);
  renderStratumBox();
  renderBlocksHistory(state.blocksFound, state.blocksFoundTotal ?? state.siteStats?.blocksFound, state.blocksEarnedSats ?? state.siteStats?.blocksEarnedSats);
  renderLeaderboard(state.leaderboard);
  renderGroupHashrateLeaderboard(state.topRoomHashrates);
  renderHashrateLeaderboard(state.topHashrates);

  if (els.txDrawerCount) {
    els.txDrawerCount.textContent = String(state.network?.txCount ?? 0);
  }
  if (els.txDrawer?.open) {
    const { active, solo } = myRooms();
    const refRoom = prefs.mode === 'solo' ? solo : (active || state?.activeRooms?.[0] || null);
    const nextKey = computeTxViewKey(prefs.mode, refRoom?.id || '', state.network?.height || '');
    if (txView.key !== nextKey && !txView.loading) {
      loadTransactions({ append: false });
    }
  }
  miniWidget?.update(buildWidgetSnapshot(), { force: true });
}

function showToast(message) {
  const id = `toast-${++toastSeq}`;
  const toast = document.createElement('div');
  toast.id = id;
  toast.className = 'toast';
  toast.setAttribute('popover', 'manual');

  const span = document.createElement('span');
  span.textContent = message;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'toast-close';
  btn.textContent = 'Close';
  btn.setAttribute('popovertarget', id);
  btn.setAttribute('popovertargetaction', 'hide');

  toast.append(span, btn);
  els.toastRegion.appendChild(toast);

  let timer = null;
  const removeToast = () => {
    clearTimeout(timer);
    if (toast.isConnected) toast.remove();
  };
  const scheduleDismiss = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (toast.contains(document.activeElement)) return;
      try { toast.hidePopover?.(); } catch { /* ignore */ }
      toast.classList.remove(':popover-open');
      removeToast();
    }, 9000);
  };

  btn.addEventListener('click', () => {
    const activeWasInside = toast.contains(document.activeElement);
    try { toast.hidePopover?.(); } catch { /* ignore */ }
    toast.classList.remove(':popover-open');
    removeToast();
    if (activeWasInside) {
      const nextBtn = els.toastRegion.querySelector('.toast-close');
      if (nextBtn) nextBtn.focus();
      else if (lastFocusedBeforeToast?.isConnected) lastFocusedBeforeToast.focus();
    }
  });
  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', () => scheduleDismiss());

  if (document.activeElement instanceof HTMLElement && !els.toastRegion.contains(document.activeElement)) {
    lastFocusedBeforeToast = document.activeElement;
  }

  try {
    if (typeof toast.showPopover === 'function') toast.showPopover();
    else toast.classList.add(':popover-open');
  } catch {
    toast.classList.add(':popover-open');
  }

  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
  } else {
    els.srAnnouncer.textContent = '';
    setTimeout(() => { els.srAnnouncer.textContent = message; }, 50);
  }

  scheduleDismiss();
}

// Event listeners
els.address.addEventListener('blur', () => {
  if (els.address.value.trim()) addressInteracted = true;
  validateAddressField(addressInteracted);
});

els.address.addEventListener('input', () => {
  if (addressInteracted) validateAddressField(false);
  renderMinerUI();
  renderMyBlocks();
  renderStratumBox();
});

els.address.addEventListener('paste', () => {
  setTimeout(() => {
    addressInteracted = true;
    const decoded = validateAddressField(true);
    if (decoded) {
      const label = ADDRESS_TYPE_LABELS[decoded.type] || decoded.type;
      const cta = prefs.mode === 'solo' ? 'click MINE SOLO to start immediately.' : 'click JOIN to enter.';
      setStatus(`Valid ${label} (${decoded.type}) address — ${cta}`, 'good');
    }
    renderMinerUI();
    renderMyBlocks();
    renderStratumBox();
  }, 0);
});

const openBlocksDrawer = () => {
  if (!els.myBlocksCount?.classList.contains('has-blocks') || !els.blocksDrawer) return;
  els.blocksDrawer.open = true;
  els.blocksDrawer.scrollIntoView({ behavior: 'smooth', block: 'start' });
};
els.myBlocksCount?.addEventListener('click', openBlocksDrawer);
els.myBlocksCount?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    openBlocksDrawer();
  }
});

async function setMode(nextMode) {
  const mode = nextMode === 'solo' ? 'solo' : 'room';
  if (prefs.mode === mode) return;
  const wasSolo = prefs.mode === 'solo';
  if (miner.running) {
    const prevSoloId = miner.roomId;
    armed = false;
    setSessionJoined(false);
    miner.stop();
    if (wasSolo) stopSoloMining(prevSoloId, myAddress);
  }
  prefs.mode = mode;
  savePrefs();
  syncModeButtons();
  txView.key = null;
  render();
  miniWidget?.update(buildWidgetSnapshot(), { force: true });
  if (els.txDrawer?.open) loadTransactions({ append: false });
}

els.modeRoomBtn?.addEventListener('click', () => setMode('room'));
els.modeSoloBtn?.addEventListener('click', () => setMode('solo'));

els.mineForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (miner.running) {
    const prevRoomId = miner.roomId;
    armed = false;
    setSessionJoined(false);
    autoRejoinedKey = null;
    autoRejoinRetryAt = 0;
    miner.stop();
    if (prefs.mode === 'solo') await stopSoloMining(prevRoomId, myAddress);
    renderMinerUI();
    renderHeaderVisualizer();
    return;
  }

  addressInteracted = true;
  const decoded = validateAddressField(true);
  if (!decoded) {
    els.address.focus();
    return;
  }

  if (prefs.mode === 'solo') {
    armed = true;
    els.mineBtn.disabled = true;
    try {
      const soloRes = await startSoloMining(decoded.address);
      if (!soloRes) {
        armed = false;
        return;
      }
      stopBenchmark(false);
      const cfg = currentMinerSettings();
      miner.start({ threads: cfg.threads, duty: cfg.duty, roomId: soloRes.roomId, address: decoded.address });
      if (els.txDrawer?.open) loadTransactions({ append: false });
    } finally {
      els.mineBtn.disabled = false;
      renderMinerUI();
      renderSideIndicator();
    }
    return;
  }

  const activeMatch = state?.activeRooms?.find((r) => r.participants.some((p) => p.address === decoded.address));
  if (activeMatch) {
    myAddress = decoded.address;
    armed = true;
    setSessionJoined(true);
    startMinerIfReady();
    return;
  }
  const waitingMatch = state?.waitingRooms?.find((r) => r.participants.some((p) => p.address === decoded.address));
  if (waitingMatch) {
    myAddress = decoded.address;
    armed = true;
    setSessionJoined(true);
    setStatus(`Waiting in Room #${waitingMatch.roomNumber} (${waitingMatch.count}/${state.capacity}) — starts at 00:00`, 'good');
    renderMinerUI();
    return;
  }

  armed = true;
  els.mineBtn.disabled = true;
  try {
    const ok = await joinRoom(decoded.address);
    if (!ok) armed = false;
  } finally {
    els.mineBtn.disabled = false;
    renderMinerUI();
    renderSideIndicator();
  }
});

els.benchBtn.addEventListener('click', startBenchmark);

els.remember.addEventListener('change', () => {
  prefs.remember = els.remember.checked;
  if (!prefs.remember) prefs.address = '';
  else prefs.address = els.address.value.trim();
  savePrefs();
});

els.autoRejoin.addEventListener('change', () => {
  prefs.autoRejoin = els.autoRejoin.checked;
  savePrefs();
  if (els.autoRejoin.checked) {
    autoRejoinedKey = null;
    autoRejoinRetryAt = 0;
    maybeAutoRejoin();
  }
});

els.fiatToggle.addEventListener('change', () => {
  prefs.showUsd = els.fiatToggle.checked;
  savePrefs();
  renderSideIndicator();
  if (state) renderBlocksHistory(state.blocksFound, state.blocksFoundTotal ?? state.siteStats?.blocksFound, state.blocksEarnedSats ?? state.siteStats?.blocksEarnedSats);
  if (els.txDrawer?.open && txView.data) renderTransactions();
});

els.txDrawer?.addEventListener('toggle', () => {
  if (els.txDrawer.open && !txView.loading) {
    loadTransactions({ append: false });
  }
});

els.txRefreshBtn?.addEventListener('click', () => {
  loadTransactions({ append: false });
});

els.txMoreBtn?.addEventListener('click', () => {
  loadTransactions({ append: true });
});

els.coolMode.addEventListener('change', () => {
  prefs.coolMode = els.coolMode.checked;
  savePrefs();
  syncCoolModeUI();
});

els.threads.addEventListener('change', () => {
  prefs.threads = Number(els.threads.value) || 1;
  savePrefs();
  syncCoolModeUI();
});

els.throttle.addEventListener('input', () => {
  els.throttleOut.textContent = `${els.throttle.value}%`;
  prefs.throttle = Number(els.throttle.value) || 25;
  savePrefs();
  syncCoolModeUI();
});

// Boot
function buildWidgetSnapshot() {
  const { active, waiting, solo, display } = myRooms();
  const isSolo = prefs.mode === 'solo';
  const myActive = isSolo ? solo : active;
  const s = lastMinerStats;
  const hashing = Boolean(s.running && !s.paused);
  const phase = state?.phase || 'idle';
  return {
    mode: prefs.mode,
    chain: els.chainBadge?.textContent || state?.chain || '—',
    btcPrice: els.btcPriceVal?.textContent || '—',
    nonceHex: els.hdrNonceHex?.textContent || '00 00 00 00',
    hashing,
    liveHash: els.vizLiveHash?.textContent || '—',
    bestZeros: els.myZeros?.textContent || '0',
    slotsText: isSolo ? `${solo ? 1 : 0} / 1` : (display ? `${display.count} / ${state?.capacity ?? 15}` : `0 / ${state?.capacity ?? 15}`),
    phaseText: myActive ? 'MINING' : isSolo ? 'SOLO' : waiting ? 'WAITING' : phase.toUpperCase(),
    timerLabel: els.sideTimerLabel?.textContent || 'STARTS IN',
    countdown: els.countdown?.textContent || '--:--',
    myRate: els.myRate?.textContent || '0 H/s',
    groupRate: els.roomRate?.textContent || '0 H/s',
    odds: els.roomOdds?.textContent || '—',
    mineLabel: els.mineBtn?.textContent || (isSolo ? 'MINE SOLO' : 'JOIN'),
    mineStop: Boolean(els.mineBtn?.classList.contains('stop')),
    mineDisabled: Boolean(els.mineBtn?.disabled),
    coolMode: Boolean(els.coolMode?.checked),
  };
}

let miniWidget = null;
miniWidget = initMiniWidget({
  button: els.widgetBtn,
  getSnapshot: buildWidgetSnapshot,
  onToggleMine: () => {
    if (!lastMinerStats.running && !validateAddressField(false)) {
      window.focus();
      els.address.focus();
      setStatus('Enter a valid Bitcoin address before joining.', 'bad');
      miniWidget.update(buildWidgetSnapshot(), { force: true });
      return;
    }
    els.mineForm.requestSubmit();
  },
  onToggleCool: (checked) => {
    els.coolMode.checked = Boolean(checked);
    prefs.coolMode = els.coolMode.checked;
    savePrefs();
    syncCoolModeUI();
    miniWidget.update(buildWidgetSnapshot(), { force: true });
  },
  onSelectMode: (mode) => {
    setMode(mode);
    miniWidget.update(buildWidgetSnapshot(), { force: true });
  },
  onFocusMain: () => { window.focus(); },
  onBlocked: (msg) => { showToast(msg); },
  announce: (msg) => {
    if (typeof document.ariaNotify === 'function') {
      document.ariaNotify(msg);
    } else if (els.srAnnouncer) {
      els.srAnnouncer.textContent = '';
      setTimeout(() => { els.srAnnouncer.textContent = msg; }, 50);
    }
  },
});

syncCoolModeUI();
initTour({ howDialog: els.howDialog });
initSourceDrawer({
  announce: (msg) => {
    if (typeof document.ariaNotify === 'function') {
      document.ariaNotify(msg);
    } else if (els.srAnnouncer) {
      els.srAnnouncer.textContent = '';
      setTimeout(() => { els.srAnnouncer.textContent = msg; }, 50);
    }
  },
});

fetch('/api/state', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((data) => {
    if (data && !state) {
      state = data;
      clockOffset = data.serverTime - Date.now();
      render();
      maybeAutoRejoin();
      startMinerIfReady();
    }
  })
  .catch(() => {});

const events = new EventSource('/api/events');
events.onopen = () => {
  sseConnected = true;
  render();
};
events.onerror = () => {
  sseConnected = false;
  render();
};
events.addEventListener('state', (e) => {
  sseConnected = true;
  state = JSON.parse(e.data);
  clockOffset = state.serverTime - Date.now();
  render();
  maybeAutoRejoin();
  startMinerIfReady();
});
events.addEventListener('job', (e) => {
  let info = null;
  try { info = JSON.parse(e.data); } catch { /* ignore */ }
  if (info?.roomId && miner.roomId && info.roomId !== miner.roomId) return;
  miner.newJob(info);
});
events.addEventListener('block', (e) => {
  const b = JSON.parse(e.data);
  const by = b.finder ? ` by ${fmt.shortAddr(b.finder)}` : '';
  const total = b.totalSats ? fmt.btc(b.totalSats, 4) : fmt.btc(b.shareSats, 4);
  showToast(`Block #${b.height} found${by} · ${total} earned (${fmt.btc(b.shareSats)}/share)`);

  const addr = myAddress || els.address.value.trim();
  const { active, solo } = myRooms();
  const isMine = Boolean(addr && (b.finder === addr || (Array.isArray(b.payouts) && b.payouts.some((p) => p?.address === addr))));
  const isMyRoom = Boolean((active && b.roundId === active.id) || (solo && b.roundId === solo.id));
  if (isMine || isMyRoom) {
    const key = b.hash || `${b.height ?? ''}:${b.at ?? ''}`;
    if (key && key !== lastFlashedBlockKey) {
      lastFlashedBlockKey = key;
      flashMyBlocksRow();
    }
  }
});

setInterval(renderTimer, 1000);
window.addEventListener('pagehide', () => miner.beaconStop());
