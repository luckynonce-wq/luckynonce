// SPDX-License-Identifier: MIT
/**
 * Always-on-top Floating Desktop Mini-Widget.
 * Uses the Document Picture-in-Picture API where supported (Chrome/Edge/Brave),
 * with a compact popup window fallback for other desktop browsers.
 * Styled exclusively via external /css/style.css to satisfy strict CSP (`style-src 'self'`).
 */

const MIN_UPDATE_MS = 80;
const WIDGET_WIDTH = 344;
const WIDGET_HEIGHT = 232;

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function initMiniWidget({
  button,
  onToggleMine,
  onToggleCool,
  onSelectMode,
  onFocusMain,
  getSnapshot,
  announce,
  onBlocked,
} = {}) {
  if (!button) return { update() {}, flashBlock() {}, isOpen: () => false, close() {} };

  const hasDocPiP = 'documentPictureInPicture' in window;
  const isCoarsePointer = window.matchMedia?.('(pointer: coarse)').matches;
  if (!hasDocPiP && isCoarsePointer) {
    button.hidden = true;
    return { update() {}, flashBlock() {}, isOpen: () => false, close() {} };
  }
  button.hidden = false;

  let pipWin = null;
  let refs = null;
  let lastRenderAt = 0;
  let trailingTimer = null;
  let pendingSnapshot = null;
  let flashTimer = null;
  let flashCleanup = null;

  function setButtonState(open) {
    button.setAttribute('aria-pressed', open ? 'true' : 'false');
    button.title = open
      ? 'Close floating desktop mini-widget'
      : 'Pop out an always-on-top floating desktop mini-widget';
  }

  function applySnapshot(snap) {
    if (!pipWin || pipWin.closed || !refs || !snap) return;
    refs.chain.textContent = snap.chain || '—';
    refs.price.textContent = snap.btcPrice ? `BTC ${snap.btcPrice}` : 'BTC —';

    refs.nonceBox.classList.toggle('hashing', Boolean(snap.hashing));
    refs.nonceVal.textContent = snap.nonceHex || '00 00 00 00';
    refs.dot.classList.toggle('live', Boolean(snap.hashing));
    refs.hashVal.textContent = snap.liveHash || '—';
    refs.bestVal.textContent = `BEST ${snap.bestZeros ?? '0'}b`;

    const isSolo = snap.mode === 'solo';
    refs.modeSharedBtn.classList.toggle('active', !isSolo);
    refs.modeSharedBtn.setAttribute('aria-pressed', isSolo ? 'false' : 'true');
    refs.modeSoloBtn.classList.toggle('active', isSolo);
    refs.modeSoloBtn.setAttribute('aria-pressed', isSolo ? 'true' : 'false');

    refs.roomVal.textContent = snap.slotsText || '0 / 15';
    refs.phaseVal.textContent = snap.phaseText || 'WAITING';
    refs.timerVal.textContent = isSolo ? (snap.phaseText === 'MINING' ? 'LIVE' : '') : (snap.countdown || '--:--');
    refs.timerVal.title = isSolo
      ? 'Continuous solo mining until next Bitcoin block'
      : `${snap.timerLabel || 'STARTS IN'} ${snap.countdown || '--:--'}`;
    refs.rateVal.textContent = `YOU ${snap.myRate || '0 H/s'}`;
    refs.grpVal.textContent = `GRP ${snap.groupRate || '0 H/s'}`;
    refs.oddsLbl.textContent = isSolo ? 'SOLO ODDS' : 'ROOM ODDS';
    refs.oddsVal.textContent = snap.odds || '—';

    refs.mineBtn.textContent = snap.mineLabel || 'JOIN';
    refs.mineBtn.classList.toggle('stop', Boolean(snap.mineStop));
    refs.mineBtn.disabled = Boolean(snap.mineDisabled);
    refs.coolInput.checked = Boolean(snap.coolMode);
  }

  function update(snapshot, { force = false } = {}) {
    if (!pipWin || pipWin.closed || !snapshot) return;
    pendingSnapshot = snapshot;
    const now = performance.now();
    const elapsed = now - lastRenderAt;
    if (force || elapsed >= MIN_UPDATE_MS) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
      lastRenderAt = now;
      applySnapshot(pendingSnapshot);
    } else if (!trailingTimer) {
      trailingTimer = setTimeout(() => {
        trailingTimer = null;
        if (!pipWin || pipWin.closed || !pendingSnapshot) return;
        lastRenderAt = performance.now();
        applySnapshot(pendingSnapshot);
      }, MIN_UPDATE_MS - elapsed);
    }
  }

  function cleanup() {
    clearTimeout(trailingTimer);
    trailingTimer = null;
    if (flashCleanup) {
      flashCleanup();
    } else {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    pendingSnapshot = null;
    pipWin = null;
    refs = null;
    setButtonState(false);
  }

  function flashBlock() {
    const target = pipWin && !pipWin.closed ? pipWin.document?.body : null;
    if (!target) return;
    if (flashCleanup) flashCleanup();
    void target.offsetWidth;
    target.classList.add('flash-block');
    const done = (e) => {
      if (e && e.target !== target && e.animationName !== 'block-found-flash-overlay') return;
      clearTimeout(flashTimer);
      flashTimer = null;
      target.classList.remove('flash-block');
      target.removeEventListener?.('animationend', done);
      if (flashCleanup === done) flashCleanup = null;
    };
    flashCleanup = done;
    target.addEventListener?.('animationend', done);
    flashTimer = setTimeout(() => done(), 5800);
  }

  function close() {
    if (pipWin && !pipWin.closed) {
      try { pipWin.close(); } catch { /* ignore */ }
    }
    cleanup();
    announce?.('Desktop mini-widget closed');
  }

  function buildWidgetDom(win) {
    const doc = win.document;
    doc.title = 'LUCKY_NONCE · Widget';
    doc.head.textContent = '';
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('/css/style.css', location.href).href;
    doc.head.appendChild(link);

    doc.body.textContent = '';
    doc.body.className = 'pip-body';

    const wrap = el(doc, 'div', 'pip-wrap');

    const head = el(doc, 'div', 'pip-head');
    const brand = el(doc, 'span', 'pip-brand', 'LUCKY_NONCE');
    const headRight = el(doc, 'span', 'pip-head-right');
    const chain = el(doc, 'span', 'pip-chain', '—');
    const price = el(doc, 'span', 'pip-price', 'BTC —');
    headRight.append(price, chain);
    head.append(brand, headRight);

    const hashRow = el(doc, 'div', 'pip-hash-row');
    const nonceBox = el(doc, 'div', 'pip-nonce');
    const nonceLbl = el(doc, 'span', 'pip-kicker', 'NNONCE');
    const nonceVal = el(doc, 'code', 'pip-nonce-hex', '00 00 00 00');
    nonceBox.append(nonceLbl, nonceVal);

    const digestBox = el(doc, 'div', 'pip-digest');
    const digestTop = el(doc, 'div', 'pip-digest-top');
    const dot = el(doc, 'i', 'pip-dot');
    dot.setAttribute('aria-hidden', 'true');
    const digestLbl = el(doc, 'span', 'pip-kicker', 'SHA256d');
    const bestVal = el(doc, 'span', 'pip-best', 'BEST 0b');
    digestTop.append(dot, digestLbl, bestVal);
    const hashVal = el(doc, 'code', 'pip-hash-val', '—');
    digestBox.append(digestTop, hashVal);
    hashRow.append(nonceBox, digestBox);

    const grid = el(doc, 'div', 'pip-grid');
    const cellRoom = el(doc, 'div', 'pip-cell');
    const roomLbl = el(doc, 'span', 'pip-kicker', 'ROOM');
    const roomLine = el(doc, 'div', 'pip-val-row');
    const roomVal = el(doc, 'strong', 'pip-val', '0 / 15');
    const phaseVal = el(doc, 'span', 'pip-sub', 'WAITING');
    roomLine.append(roomVal, phaseVal);
    cellRoom.append(roomLbl, roomLine);

    const cellMode = el(doc, 'div', 'pip-cell');
    const modeHead = el(doc, 'div', 'pip-cell-head');
    const modeLbl = el(doc, 'span', 'pip-kicker', 'MODE');
    const timerVal = el(doc, 'span', 'pip-timer-inline', '--:--');
    modeHead.append(modeLbl, timerVal);

    const modeSwitch = el(doc, 'div', 'pip-mode-switch');
    modeSwitch.setAttribute('role', 'group');
    modeSwitch.setAttribute('aria-label', 'Mining mode');

    const modeSharedBtn = el(doc, 'button', 'pip-mode-btn active', 'SHARED');
    modeSharedBtn.type = 'button';
    modeSharedBtn.setAttribute('aria-pressed', 'true');
    modeSharedBtn.title = 'Shared room mining (up to 15 miners, 10-min rounds)';
    modeSharedBtn.addEventListener('click', () => onSelectMode?.('room'));

    const modeSoloBtn = el(doc, 'button', 'pip-mode-btn', 'SOLO');
    modeSoloBtn.type = 'button';
    modeSoloBtn.setAttribute('aria-pressed', 'false');
    modeSoloBtn.title = 'True solo mining (100% reward, instant start)';
    modeSoloBtn.addEventListener('click', () => onSelectMode?.('solo'));

    modeSwitch.append(modeSharedBtn, modeSoloBtn);
    cellMode.append(modeHead, modeSwitch);

    const cellRate = el(doc, 'div', 'pip-cell');
    const rateLbl = el(doc, 'span', 'pip-kicker', 'HASHRATE');
    const rateVal = el(doc, 'strong', 'pip-val pip-val-sm', 'YOU 0 H/s');
    const grpVal = el(doc, 'span', 'pip-sub', 'GRP 0 H/s');
    cellRate.append(rateLbl, rateVal, grpVal);

    const cellOdds = el(doc, 'div', 'pip-cell');
    const oddsLbl = el(doc, 'span', 'pip-kicker', 'ROOM ODDS');
    const oddsVal = el(doc, 'strong', 'pip-val pip-val-sm', '—');
    cellOdds.append(oddsLbl, oddsVal);

    grid.append(cellRoom, cellMode, cellRate, cellOdds);

    const actions = el(doc, 'div', 'pip-actions');
    const mineBtn = el(doc, 'button', 'pip-mine-btn', 'JOIN');
    mineBtn.type = 'button';
    mineBtn.addEventListener('click', () => onToggleMine?.());

    const coolLabel = el(doc, 'label', 'pip-cool');
    const coolInput = doc.createElement('input');
    coolInput.type = 'checkbox';
    coolInput.addEventListener('change', () => onToggleCool?.(coolInput.checked));
    const coolText = el(doc, 'span', null, 'Cool');
    coolLabel.append(coolInput, coolText);

    const mainBtn = el(doc, 'button', 'pip-main-btn', 'MAIN');
    mainBtn.type = 'button';
    mainBtn.title = 'Focus main LuckyNonce tab';
    mainBtn.addEventListener('click', () => onFocusMain?.());

    actions.append(mineBtn, coolLabel, mainBtn);
    wrap.append(head, hashRow, grid, actions);
    doc.body.appendChild(wrap);

    refs = {
      chain, price,
      nonceBox, nonceVal, dot, hashVal, bestVal,
      roomVal, phaseVal, modeSharedBtn, modeSoloBtn, timerVal,
      rateVal, grpVal, oddsLbl, oddsVal,
      mineBtn, coolInput,
    };
  }

  async function open() {
    if (pipWin && !pipWin.closed) {
      pipWin.focus();
      return;
    }

    let win = null;
    if (hasDocPiP) {
      try {
        win = await window.documentPictureInPicture.requestWindow({
          width: WIDGET_WIDTH,
          height: WIDGET_HEIGHT,
        });
      } catch {
        win = null;
      }
    }

    if (!win) {
      win = window.open(
        '',
        'luckynonce-mini-widget',
        `popup=yes,width=${WIDGET_WIDTH},height=${WIDGET_HEIGHT + 8},resizable=yes`,
      );
    }

    if (!win) {
      const msg = 'Mini-widget blocked here — allow popups or use Chrome/Edge on desktop.';
      announce?.(msg);
      onBlocked?.(msg);
      return;
    }

    pipWin = win;
    buildWidgetDom(pipWin);
    setButtonState(true);
    update(getSnapshot?.(), { force: true });
    announce?.('Desktop mini-widget opened');

    const handleClose = () => {
      if (pipWin === win) cleanup();
    };
    win.addEventListener('pagehide', handleClose, { once: true });
    win.addEventListener('beforeunload', handleClose, { once: true });
  }

  button.addEventListener('click', () => {
    if (pipWin && !pipWin.closed) close();
    else open();
  });

  window.addEventListener('pagehide', () => {
    if (pipWin && !pipWin.closed) {
      try { pipWin.close(); } catch { /* ignore */ }
    }
  });

  setButtonState(false);

  return {
    update,
    flashBlock,
    isOpen: () => Boolean(pipWin && !pipWin.closed),
    close,
  };
}
