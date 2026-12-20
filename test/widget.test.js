import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initMiniWidget } from '../public/js/widget.js';

function createStubElement(tagName) {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    children: [],
    textContent: '',
    title: '',
    type: '',
    disabled: false,
    checked: false,
    offsetWidth: 0,
    set className(val) {
      classes.clear();
      for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) { classes.delete(c); return false; }
          classes.add(c); return true;
        }
        if (force) classes.add(c); else classes.delete(c);
        return Boolean(force);
      },
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    appendChild: (node) => { el.children.push(node); return node; },
    append: (...nodes) => { el.children.push(...nodes); },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      const list = listeners.get(ev);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatch: (ev, payload = {}) => {
      for (const fn of [...(listeners.get(ev) || [])]) fn({ type: ev, target: el, ...payload });
    },
  };
  return el;
}

function findByClass(root, cls) {
  const out = [];
  const visit = (node) => {
    if (!node) return;
    if (node.classList?.contains(cls)) out.push(node);
    for (const child of node.children || []) visit(child);
  };
  visit(root);
  return out;
}

test('mini-widget splits MODE into SHARED and SOLO buttons and syncs snapshots', async () => {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const prevPerf = globalThis.performance;

  const pipDoc = {
    title: '',
    head: createStubElement('head'),
    body: createStubElement('body'),
    createElement: (tag) => createStubElement(tag),
  };
  const pipWin = {
    closed: false,
    document: pipDoc,
    addEventListener: () => {},
    focus: () => {},
    close: () => { pipWin.closed = true; },
  };
  const stubWindow = {
    documentPictureInPicture: {
      requestWindow: async () => pipWin,
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
  };

  globalThis.window = stubWindow;
  globalThis.location = { href: 'https://luckynonce.com/' };
  let perfNow = 1000;
  globalThis.performance = { now: () => perfNow };

  try {
    let snapshot = {
      mode: 'room',
      chain: 'mainnet',
      btcPrice: '$45,000.00',
      nonceHex: '00 00 00 01',
      hashing: false,
      liveHash: '—',
      bestZeros: '0',
      slotsText: '1 / 15',
      phaseText: 'MINING',
      timerLabel: 'ROUND ENDS',
      countdown: '09:01',
      myRate: '0 H/s',
      groupRate: '100 kH/s',
      odds: '1 in 5 quadrillion',
      mineLabel: 'JOIN',
      mineStop: false,
      mineDisabled: false,
      coolMode: true,
    };
    const selectedModes = [];

    const widgetBtn = createStubElement('button');
    const widget = initMiniWidget({
      button: widgetBtn,
      getSnapshot: () => snapshot,
      onSelectMode: (mode) => selectedModes.push(mode),
    });

    // Click widget button to open PiP window
    widgetBtn.dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.equal(widget.isOpen(), true);

    const [modeSwitch] = findByClass(pipDoc.body, 'pip-mode-switch');
    assert.ok(modeSwitch, 'expected .pip-mode-switch inside widget');
    const modeBtns = findByClass(modeSwitch, 'pip-mode-btn');
    assert.equal(modeBtns.length, 2);
    const [sharedBtn, soloBtn] = modeBtns;
    assert.equal(sharedBtn.textContent, 'SHARED');
    assert.equal(soloBtn.textContent, 'SOLO');

    const [timerInline] = findByClass(pipDoc.body, 'pip-timer-inline');
    const [mineBtn] = findByClass(pipDoc.body, 'pip-mine-btn');
    const kickers = findByClass(pipDoc.body, 'pip-kicker');
    const oddsLbl = kickers.find((k) => k.textContent === 'ROOM ODDS' || k.textContent === 'SOLO ODDS');
    assert.ok(oddsLbl);

    // Initial 'room' snapshot
    assert.equal(sharedBtn.classList.contains('active'), true);
    assert.equal(sharedBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(soloBtn.classList.contains('active'), false);
    assert.equal(soloBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(timerInline.textContent, '09:01');
    assert.equal(oddsLbl.textContent, 'ROOM ODDS');
    assert.equal(mineBtn.textContent, 'JOIN');

    // Click SOLO -> callback invoked, then apply active solo snapshot
    soloBtn.dispatch('click');
    assert.deepEqual(selectedModes, ['solo']);

    perfNow += 200;
    snapshot = {
      ...snapshot,
      mode: 'solo',
      slotsText: '1 / 1',
      phaseText: 'MINING',
      mineLabel: 'STOP MINING',
      mineStop: true,
    };
    widget.update(snapshot, { force: true });

    assert.equal(soloBtn.classList.contains('active'), true);
    assert.equal(soloBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(sharedBtn.classList.contains('active'), false);
    assert.equal(sharedBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(oddsLbl.textContent, 'SOLO ODDS');
    assert.equal(mineBtn.textContent, 'STOP MINING');
    assert.equal(timerInline.textContent, 'LIVE');

    // Idle solo clears LIVE text
    widget.update({ ...snapshot, phaseText: 'SOLO', mineLabel: 'MINE SOLO', mineStop: false }, { force: true });
    assert.equal(mineBtn.textContent, 'MINE SOLO');
    assert.equal(timerInline.textContent, '');

    // Click SHARED -> callback invoked, then apply room snapshot
    sharedBtn.dispatch('click');
    assert.deepEqual(selectedModes, ['solo', 'room']);

    widget.update({ ...snapshot, mode: 'room', phaseText: 'WAITING', countdown: '00:42', mineLabel: 'JOIN', mineStop: false }, { force: true });
    assert.equal(sharedBtn.classList.contains('active'), true);
    assert.equal(sharedBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(soloBtn.classList.contains('active'), false);
    assert.equal(soloBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(oddsLbl.textContent, 'ROOM ODDS');
    assert.equal(timerInline.textContent, '00:42');
    assert.equal(mineBtn.textContent, 'JOIN');
  } finally {
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
    globalThis.performance = prevPerf;
  }
});

test('mini-widget flashBlock toggles flash-block overlay on body and cleans up on animationend or close', async () => {
  const prevWindow = globalThis.window;
  const prevLocation = globalThis.location;
  const prevPerf = globalThis.performance;

  const pipDoc = {
    title: '',
    head: createStubElement('head'),
    body: createStubElement('body'),
    createElement: (tag) => createStubElement(tag),
  };
  const pipWin = {
    closed: false,
    document: pipDoc,
    addEventListener: () => {},
    focus: () => {},
    close: () => { pipWin.closed = true; },
  };
  globalThis.window = {
    documentPictureInPicture: { requestWindow: async () => pipWin },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
  };
  globalThis.location = { href: 'https://luckynonce.com/' };
  globalThis.performance = { now: () => 1000 };

  try {
    const widgetBtn = createStubElement('button');
    const widget = initMiniWidget({ button: widgetBtn, getSnapshot: () => ({}) });

    // Safe no-op when closed
    widget.flashBlock();
    assert.equal(pipDoc.body.classList.contains('flash-block'), false);

    // Open widget and trigger flash
    widgetBtn.dispatch('click');
    await new Promise((r) => setImmediate(r));
    assert.equal(widget.isOpen(), true);

    widget.flashBlock();
    assert.equal(pipDoc.body.classList.contains('flash-block'), true);

    // animationend clears flash-block
    pipDoc.body.dispatch('animationend', { animationName: 'block-found-flash-overlay' });
    assert.equal(pipDoc.body.classList.contains('flash-block'), false);

    // Re-trigger and close cleans up immediately
    widget.flashBlock();
    assert.equal(pipDoc.body.classList.contains('flash-block'), true);
    widget.close();
    assert.equal(pipDoc.body.classList.contains('flash-block'), false);
  } finally {
    globalThis.window = prevWindow;
    globalThis.location = prevLocation;
    globalThis.performance = prevPerf;
  }
});
