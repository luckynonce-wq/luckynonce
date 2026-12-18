// SPDX-License-Identifier: MIT
/**
 * Right-edge pull-to-reveal core audit code drawer.
 * Fetches the live browser hashing files and read-only allowlisted server
 * Bitcoin/payout/submitblock files, verifying each locally with SHA-256.
 */
import { sha256 } from '/shared/sha256.js';

const FILES = [
  { group: 'BROWSER', name: 'worker.js', path: '/js/worker.js' },
  { group: 'BROWSER', name: 'miner.js', path: '/js/miner.js' },
  { group: 'BROWSER', name: 'sha256.js', path: '/shared/sha256.js' },
  { group: 'BROWSER', name: 'address.js', path: '/shared/address.js' },
  { group: 'BROWSER', name: 'app.js', path: '/js/app.js' },
  { group: 'SERVER', name: 'coinbase.js', path: '/source/bitcoin/coinbase.js', displayPath: 'src/bitcoin/coinbase.js' },
  { group: 'SERVER', name: 'split.js', path: '/source/bitcoin/split.js', displayPath: 'src/bitcoin/split.js' },
  { group: 'SERVER', name: 'merkle.js', path: '/source/bitcoin/merkle.js', displayPath: 'src/bitcoin/merkle.js' },
  { group: 'SERVER', name: 'job.js', path: '/source/bitcoin/job.js', displayPath: 'src/bitcoin/job.js' },
  { group: 'SERVER', name: 'block.js', path: '/source/bitcoin/block.js', displayPath: 'src/bitcoin/block.js' },
  { group: 'SERVER', name: 'rpc.js', path: '/source/rpc.js', displayPath: 'src/rpc.js' },
  { group: 'SERVER', name: 'stratum.js', path: '/source/stratum.js', displayPath: 'src/stratum.js' },
  { group: 'LICENSE', name: 'LICENSE', path: '/LICENSE' },
];

const encoder = new TextEncoder();

function hexDigest(text) {
  const bytes = sha256(encoder.encode(text));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function buildLineNumbers(count) {
  const lines = new Array(count);
  for (let i = 0; i < count; i++) lines[i] = String(i + 1);
  return lines.join('\n');
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function initSourceDrawer({ announce } = {}) {
  const drawer = document.getElementById('source-drawer');
  const handle = document.getElementById('source-handle');
  const panel = document.getElementById('source-panel');
  const closeBtn = document.getElementById('source-close');
  const tabsEl = document.getElementById('source-tabs');
  const pathEl = document.getElementById('source-path');
  const statsEl = document.getElementById('source-stats');
  const shaEl = document.getElementById('source-sha');
  const copyBtn = document.getElementById('source-copy');
  const rawEl = document.getElementById('source-raw');
  const viewport = document.getElementById('source-viewport');
  const gutterEl = document.getElementById('source-gutter');
  const codeEl = document.getElementById('source-code');

  if (!drawer || !handle || !panel || !tabsEl || !codeEl) return;

  const cache = new Map();
  let currentWidth = 0;
  let selectedIndex = 0;
  let loadedOnce = false;
  let copyTimer = null;

  const maxWidth = () => Math.max(260, window.innerWidth - handle.offsetWidth);
  const defaultOpenWidth = () => Math.min(maxWidth(), Math.max(340, Math.round(window.innerWidth * 0.56), 680));

  function applyWidth(w) {
    const clamped = Math.round(Math.max(0, Math.min(maxWidth(), w)));
    currentWidth = clamped;
    drawer.style.setProperty('--source-width', `${clamped}px`);
    const isOpen = clamped > 0;
    drawer.classList.toggle('open', isOpen);
    handle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    panel.inert = !isOpen;
    if (isOpen && !loadedOnce) {
      loadedOnce = true;
      loadFile(selectedIndex);
    }
    return isOpen;
  }

  function openDrawer(width = defaultOpenWidth()) {
    const wasOpen = currentWidth > 0;
    applyWidth(width);
    if (!wasOpen) announce?.('Source code drawer opened');
  }

  function closeDrawer({ restoreFocus = false } = {}) {
    const wasOpen = currentWidth > 0;
    applyWidth(0);
    if (wasOpen) announce?.('Source code drawer closed');
    if (restoreFocus && handle.isConnected) handle.focus();
  }

  // Build file tabs cleanly with non-interactive group labels
  let prevGroup = null;
  const tabButtons = FILES.map((file, idx) => {
    if (file.group && file.group !== prevGroup) {
      prevGroup = file.group;
      const lbl = document.createElement('span');
      lbl.className = 'source-tab-group';
      lbl.setAttribute('aria-hidden', 'true');
      lbl.textContent = file.group;
      tabsEl.appendChild(lbl);
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = `source-tab-${idx}`;
    btn.className = 'source-tab';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
    if (idx === 0) btn.setAttribute('focusgroupstart', '');
    btn.tabIndex = idx === 0 ? 0 : -1;
    btn.textContent = file.name;
    btn.addEventListener('click', () => selectFile(idx, { focusTab: true }));
    tabsEl.appendChild(btn);
    return btn;
  });

  async function loadFile(idx) {
    const file = FILES[idx];
    if (!file) return;
    pathEl.textContent = file.displayPath || file.path;
    rawEl.href = file.path;

    let entry = cache.get(file.path);
    if (!entry) {
      statsEl.textContent = 'fetching…';
      shaEl.textContent = 'sha256: …';
      shaEl.title = '';
      gutterEl.textContent = '1';
      codeEl.textContent = `Fetching ${file.path}…`;
      try {
        const res = await fetch(file.path, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        const lineCount = text.split('\n').length;
        const shaHex = hexDigest(text);
        entry = {
          text,
          bytes: encoder.encode(text).length,
          lines: lineCount,
          shaHex,
          gutter: buildLineNumbers(lineCount),
        };
        cache.set(file.path, entry);
      } catch (err) {
        if (selectedIndex !== idx) return;
        statsEl.textContent = 'error';
        shaEl.textContent = err.message;
        gutterEl.textContent = '1';
        codeEl.textContent = `Failed to load ${file.path}: ${err.message}`;
        return;
      }
    }

    if (selectedIndex !== idx) return;
    statsEl.textContent = `${entry.lines} lines · ${formatBytes(entry.bytes)}`;
    shaEl.textContent = `sha256: ${entry.shaHex.slice(0, 12)}…`;
    shaEl.title = `SHA-256 computed locally in browser: ${entry.shaHex}`;
    gutterEl.textContent = entry.gutter;
    codeEl.textContent = entry.text;
    viewport.scrollTop = 0;
    viewport.scrollLeft = 0;
  }

  function selectFile(idx, { focusTab = false } = {}) {
    selectedIndex = Math.max(0, Math.min(FILES.length - 1, idx));
    tabButtons.forEach((tab, i) => {
      const selected = i === selectedIndex;
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.toggleAttribute('focusgroupstart', selected);
      tab.tabIndex = selected ? 0 : -1;
    });
    const activeTab = tabButtons[selectedIndex];
    viewport?.setAttribute('aria-labelledby', activeTab.id);
    activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focusTab) activeTab.focus();
    loadedOnce = true;
    loadFile(selectedIndex);
  }

  tabsEl.addEventListener('keydown', (e) => {
    const idx = tabButtons.indexOf(document.activeElement);
    if (idx < 0) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectFile((idx + 1) % tabButtons.length, { focusTab: true });
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectFile((idx - 1 + tabButtons.length) % tabButtons.length, { focusTab: true });
    } else if (e.key === 'Home') {
      e.preventDefault();
      selectFile(0, { focusTab: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      selectFile(tabButtons.length - 1, { focusTab: true });
    }
  });

  // Pointer drag + click toggle on vertical pull bar
  let activePointerId = null;
  let startX = 0;
  let startWidth = 0;
  let dragged = false;
  let suppressClick = false;

  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    activePointerId = e.pointerId;
    startX = e.clientX;
    startWidth = currentWidth;
    dragged = false;
    try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });

  handle.addEventListener('pointermove', (e) => {
    if (activePointerId !== e.pointerId) return;
    const delta = startX - e.clientX;
    if (!dragged && Math.abs(delta) < 4) return;
    if (!dragged) {
      dragged = true;
      drawer.classList.add('dragging');
      handle.classList.add('dragging');
    }
    applyWidth(startWidth + delta);
  });

  function finishDrag(e, cancelled = false) {
    if (activePointerId === null || (e && activePointerId !== e.pointerId)) return;
    activePointerId = null;
    drawer.classList.remove('dragging');
    handle.classList.remove('dragging');

    if (dragged) {
      suppressClick = true;
      if (cancelled) {
        applyWidth(startWidth);
        return;
      }
      if (currentWidth < 110) {
        closeDrawer();
      } else if (currentWidth < 300) {
        openDrawer(Math.min(maxWidth(), 360));
      } else {
        openDrawer(currentWidth);
      }
    } else if (!cancelled) {
      suppressClick = true;
      if (currentWidth > 0) closeDrawer();
      else openDrawer();
    }
  }

  handle.addEventListener('pointerup', (e) => finishDrag(e, false));
  handle.addEventListener('pointercancel', (e) => finishDrag(e, true));
  handle.addEventListener('lostpointercapture', (e) => finishDrag(e, false));

  handle.addEventListener('click', () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (currentWidth > 0) closeDrawer();
    else openDrawer();
  });

  handle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const base = currentWidth === 0 ? Math.min(maxWidth(), 360) : currentWidth + 60;
      openDrawer(base);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      const next = currentWidth - 60;
      if (next < 110) closeDrawer();
      else openDrawer(next);
    } else if (e.key === 'Home') {
      e.preventDefault();
      openDrawer();
    } else if (e.key === 'End') {
      e.preventDefault();
      closeDrawer();
    }
  });

  closeBtn?.addEventListener('click', () => closeDrawer({ restoreFocus: true }));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentWidth > 0) {
      e.preventDefault();
      closeDrawer({ restoreFocus: true });
    }
  });

  copyBtn?.addEventListener('click', async () => {
    const file = FILES[selectedIndex];
    const entry = file ? cache.get(file.path) : null;
    if (!entry?.text) return;
    try {
      await navigator.clipboard.writeText(entry.text);
      copyBtn.textContent = 'COPIED ✓';
    } catch {
      copyBtn.textContent = 'COPY ERR';
    }
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copyBtn.textContent = 'COPY'; }, 1800);
  });

  window.addEventListener('resize', () => {
    if (currentWidth > 0) applyWidth(currentWidth);
  });
}
