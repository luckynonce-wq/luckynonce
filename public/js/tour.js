// SPDX-License-Identifier: MIT
/**
 * Interactive block header & site tour (soft blue-green tinted overlays).
 */

const TOUR_SEEN_KEY = 'luckynonce.tourSeen.v1';

const STEPS = [
  {
    selector: '[data-field="version"]',
    title: 'nVersion (Bytes 0–3 · 4 Bytes)',
    body: 'Block version field in little-endian hex. Signals support for Bitcoin soft-fork upgrades like Taproot and SegWit.',
  },
  {
    selector: '[data-field="prev"]',
    title: 'hashPrevBlock (Bytes 4–35 · 32 Bytes)',
    body: 'Links this candidate block directly to the current tip of the Bitcoin chain. Whenever a new block arrives on the network, this field updates immediately.',
  },
  {
    selector: '[data-field="merkle"]',
    title: 'hashMerkleRoot (Bytes 36–67 · 32 Bytes)',
    body: 'Cryptographic root of every transaction in the block, starting with the coinbase. Every participant\'s self-custody payout address is written into that coinbase and locked here—so the Bitcoin network pays everyone directly on-chain.',
  },
  {
    selector: '[data-field="time"]',
    title: 'nTime (Bytes 68–71 · 4 Bytes)',
    body: 'Block timestamp in little-endian Unix seconds, synced from bitcoind and refreshed periodically alongside mempool fees.',
  },
  {
    selector: '[data-field="bits"]',
    title: 'nBits (Bytes 72–75 · 4 Bytes)',
    body: 'Compact representation of the network difficulty target. It sets the threshold for how many leading zeros a winning block hash needs.',
  },
  {
    selector: '#nonce-cell',
    title: 'nNonce (Bytes 76–79 · 4 Bytes · Live)',
    body: 'The 32-bit counter your browser increments on every hash attempt. Each browser worker gets a unique coinbase extranonce so nobody repeats anyone else\'s work.',
  },
  {
    selector: '.hash-strip',
    title: 'Double SHA-256 vs. Target',
    body: 'Every hash runs SHA-256(SHA-256(header)) across all 80 bytes. If the resulting hash is less than or equal to TARGET, the server broadcasts the winning block immediately via submitblock.',
  },
  {
    selector: '#btc-price',
    title: 'Live BTC / USD Spot Price',
    body: 'Streams live every second from Coinbase Exchange so you can track spot BTC/USD and preview USD payout estimates when Show USD is enabled in Controls.',
  },
  {
    selector: '#mode-switch',
    title: 'Choose Mode: Shared Room vs. Solo Mine',
    body: 'Switch between SHARED ROOM (up to 15 miners, 10-minute rounds, equal 1 / N split) and SOLO MINE (instant start with zero wait—100% of the block reward + fees goes strictly to your address).',
  },
  {
    selector: '#mine-form',
    title: 'Join Room or Start Solo Immediately',
    body: 'Paste a self-custody Bitcoin address (verified immediately on paste). In Shared Room mode click JOIN before 00:00; in Solo Mine mode click MINE SOLO to begin hashing right away.',
  },
  {
    selector: '.util-bar',
    title: 'Cool Mode & 10s Hashrate Test',
    body: 'Cool Mode caps hashing at 1 thread and 25% duty to protect battery and thermals. TEST HASHRATE runs a 10-second steady-state benchmark while waiting; active mining continues even in background tabs until you click STOP MINING.',
  },
  {
    selector: '#tx-drawer',
    title: 'Block Transactions Inspector',
    body: 'Expand anytime to snoop on the real transactions inside your candidate block—Tx #0 Coinbase payout split plus live mempool FROM/TO addresses, BTC amounts, fees, and OP_RETURN notes.',
  },
  {
    selector: '#stratum-drawer',
    title: 'Connect Desktop / ASIC Miner',
    body: 'Expand to copy your Stratum v1 URL and payout address for Bitaxe, Antminer, WhatsMiner, CGMiner, or cpuminer (AsicBoost & VarDiff supported). Append .solo (<address>.solo) for 100% solo Stratum mining, or omit it to pool in rooms.',
  },
  {
    selector: '.stage-side',
    title: 'Your Room / Solo Status & Odds',
    body: 'In Shared Room mode, rooms hold up to 15 miners and split 100% equally (1 / N). In Solo Mine mode, the panel locks to 1 / 1 (100% yours) continuously. Hover any filled square for live hashrate (green = ASIC).',
  },
  {
    selector: '#leaderboard-drawer',
    title: 'Site Leaderboards · Top 10',
    body: 'Expand to view Top-10 Live Group Hashrates by room alongside Top-10 Live Individual Hashrates (tagged by room or SOLO), plus the persistent Top-10 Closest Hashes underneath.',
  },
  {
    selector: '#blocks-drawer',
    title: 'Blocks Found History',
    body: 'Expand to inspect the permanent history of total blocks found and BTC earned, including each winning block height, hash, who found it, and the per-miner split.',
  },
  {
    selector: '#source-handle',
    placement: 'left',
    fixed: true,
    title: 'Open-Source Core Code Pull-Out',
    body: 'Grab and drag this right-edge bar left (or click it) to audit the MIT-licensed browser hashing code alongside the server coinbase, split, and submitblock code—each verified locally by SHA-256.',
  },
  {
    selector: '#menu-btn',
    placement: 'bottom-right',
    title: 'Menu · How LuckyNonce & Bitcoin Work',
    body: 'Open the menu anytime to review how LuckyNonce works, read the "How Bitcoin mining works" guide (block rewards, halvings, and shared coinbase payouts), jump to desktop/ASIC setup, or replay this tour.',
  },
];

function openPopover(el) {
  try {
    if (typeof el.showPopover === 'function') el.showPopover();
    else el.classList.add(':popover-open');
  } catch {
    el.classList.add(':popover-open');
  }
}

function closePopover(el) {
  try {
    if (typeof el.hidePopover === 'function') el.hidePopover();
  } catch { /* ignore */ }
  el.classList.remove(':popover-open');
}

function isPopoverOpen(el) {
  try {
    return el.matches(':popover-open') || el.classList.contains(':popover-open');
  } catch {
    return el.classList.contains(':popover-open');
  }
}

export function initTour({ howDialog } = {}) {
  const tourBtn = document.getElementById('tour-btn');
  const howTourBtn = document.getElementById('how-tour-btn');
  const promptEl = document.getElementById('tour-prompt');
  const startBtn = document.getElementById('tour-start-btn');
  const dismissBtn = document.getElementById('tour-dismiss-btn');
  const promptCloseBtn = document.getElementById('tour-prompt-x');
  const stepEl = document.getElementById('tour-popover');
  const progressEl = document.getElementById('tour-progress');
  const titleEl = document.getElementById('tour-step-title');
  const bodyEl = document.getElementById('tour-step-body');
  const prevBtn = document.getElementById('tour-prev-btn');
  const nextBtn = document.getElementById('tour-next-btn');
  const closeBtn = document.getElementById('tour-close-btn');

  if (!promptEl || !stepEl) return;

  let activeIndex = -1;
  let highlighted = null;
  let promptTimer = null;
  const supportsAnchor = typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end');

  function clearHighlight() {
    if (highlighted) {
      highlighted.classList.remove('tour-highlight');
      highlighted = null;
    }
  }

  function positionFallback(target, step = null) {
    if (supportsAnchor || window.innerWidth <= 580) return;
    const rect = target.getBoundingClientRect();
    const popRect = stepEl.getBoundingClientRect();
    const margin = 12;
    let top;
    let left;
    if (step?.placement === 'left') {
      left = Math.max(margin, rect.left - popRect.width - 14);
      const maxTop = Math.max(margin, window.innerHeight - popRect.height - margin);
      top = Math.min(maxTop, Math.max(margin, (window.innerHeight - popRect.height) / 2));
    } else if (step?.placement === 'bottom-right') {
      top = rect.bottom + margin;
      const maxLeft = Math.max(margin, window.innerWidth - popRect.width - margin);
      left = Math.min(maxLeft, Math.max(margin, rect.left));
    } else {
      top = rect.bottom + margin;
      if (top + popRect.height > window.innerHeight - margin) {
        top = Math.max(margin, rect.top - popRect.height - margin);
      }
      const maxLeft = Math.max(margin, window.innerWidth - popRect.width - margin);
      left = Math.min(maxLeft, Math.max(margin, rect.left + (rect.width - popRect.width) / 2));
    }
    stepEl.style.setProperty('--tour-top', `${Math.round(top)}px`);
    stepEl.style.setProperty('--tour-bottom', 'auto');
    stepEl.style.setProperty('--tour-left', `${Math.round(left)}px`);
  }

  function markSeen() {
    if (promptTimer) {
      clearTimeout(promptTimer);
      promptTimer = null;
    }
    try { localStorage.setItem(TOUR_SEEN_KEY, '1'); } catch { /* ignore */ }
  }

  function renderStep(index, { focusNext = false } = {}) {
    clearHighlight();
    const step = STEPS[index];
    const target = document.querySelector(step.selector);
    activeIndex = index;

    stepEl.classList.toggle('tour-place-left', step.placement === 'left');
    stepEl.classList.toggle('tour-place-bottom-right', step.placement === 'bottom-right');
    progressEl.textContent = `${index + 1} / ${STEPS.length}`;
    titleEl.textContent = step.title;
    bodyEl.textContent = step.body;
    prevBtn.disabled = index === 0;
    nextBtn.textContent = index === STEPS.length - 1 ? 'FINISH' : 'NEXT';

    if (target) {
      target.classList.add('tour-highlight');
      highlighted = target;
      if (!step.fixed) {
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
      }
    }

    if (!isPopoverOpen(stepEl)) openPopover(stepEl);
    if (target) positionFallback(target, step);
    if (focusNext) nextBtn.focus();
  }

  function stopTour({ restoreFocus = true } = {}) {
    activeIndex = -1;
    closePopover(stepEl);
    clearHighlight();
    stepEl.classList.remove('tour-place-left', 'tour-place-bottom-right');
    if (restoreFocus && tourBtn?.isConnected) tourBtn.focus({ preventScroll: true });
  }

  function startTour() {
    markSeen();
    closePopover(promptEl);
    renderStep(0, { focusNext: true });
  }

  tourBtn?.addEventListener('click', startTour);
  howTourBtn?.addEventListener('click', () => {
    if (howDialog?.open) howDialog.close();
    startTour();
  });
  startBtn?.addEventListener('click', startTour);
  dismissBtn?.addEventListener('click', () => { markSeen(); closePopover(promptEl); });
  promptCloseBtn?.addEventListener('click', () => { markSeen(); closePopover(promptEl); });

  prevBtn?.addEventListener('click', () => {
    if (activeIndex > 0) renderStep(activeIndex - 1);
  });
  nextBtn?.addEventListener('click', () => {
    if (activeIndex < STEPS.length - 1) renderStep(activeIndex + 1);
    else stopTour({ restoreFocus: true });
  });
  closeBtn?.addEventListener('click', () => stopTour({ restoreFocus: true }));

  stepEl.addEventListener('toggle', (e) => {
    if (e.newState === 'closed' && activeIndex >= 0) {
      activeIndex = -1;
      clearHighlight();
      stepEl.classList.remove('tour-place-left');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (activeIndex < 0) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      stopTour({ restoreFocus: true });
    } else if (e.key === 'ArrowRight' && activeIndex < STEPS.length - 1) {
      e.preventDefault();
      renderStep(activeIndex + 1);
    } else if (e.key === 'ArrowLeft' && activeIndex > 0) {
      e.preventDefault();
      renderStep(activeIndex - 1);
    }
  });

  window.addEventListener('resize', () => {
    if (activeIndex >= 0 && highlighted) positionFallback(highlighted, STEPS[activeIndex]);
  });

  // First-visit invite popup (without stealing focus on page load)
  let seen = false;
  try { seen = localStorage.getItem(TOUR_SEEN_KEY) === '1'; } catch { /* ignore */ }
  if (!seen) {
    promptTimer = setTimeout(() => {
      promptTimer = null;
      if (activeIndex < 0 && !howDialog?.open) openPopover(promptEl);
    }, 700);
  }
}
