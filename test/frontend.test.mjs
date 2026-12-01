import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return !!force;
    },
    toArray: () => [...set],
  };
}

function makeStyle(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    cssText: '',
    colorScheme: '',
    setProperty: (k, v) => map.set(k, String(v)),
    getPropertyValue: (k) => map.get(k) || '',
    removeProperty: (k) => map.delete(k),
  };
}

function makeElement(tag = 'div', id = '') {
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    innerHTML: '',
    textContent: '',
    scrollHeight: 20,
    clientHeight: 20,
    clientWidth: 400,
    offsetHeight: 40,
    offsetWidth: 100,
    tabIndex: 0,
    dataset: {},
    style: makeStyle(),
    classList: makeClassList(),
    children: [],
    parentNode: null,
    nextElementSibling: null,
    previousElementSibling: null,
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild: (child) => {
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    replaceChildren: (...kids) => {
      el.children = kids;
    },
    remove: () => {},
    focus: () => {},
    scrollIntoView: () => {},
    closest: () => null,
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch: (ev, eventObj = {}) => {
      const list = listeners.get(ev) || [];
      for (const fn of list) fn({ target: el, preventDefault: () => {}, stopPropagation: () => {}, ...eventObj });
    },
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. node --check on all modified JS files
// ---------------------------------------------------------------------------
for (const rel of ['lib/client.js', 'board/app.js', 'board/hive.js', 'board/preload.js']) {
  const full = path.join(rootDir, rel);
  execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
}

// ---------------------------------------------------------------------------
// 2. preload.js: message source guard + dsh-swarm-theme token & theme sync
// ---------------------------------------------------------------------------
{
  const listeners = new Map();
  const rootEl = {
    dataset: {},
    style: makeStyle(),
    getAttribute: (k) => (k === 'data-theme' ? rootEl.dataset.theme : null),
    classList: makeClassList(),
  };
  const bodyEl = {
    dataset: {},
    style: makeStyle(),
    getAttribute: () => null,
    classList: makeClassList(),
  };
  const parentWin = { name: 'parent' };
  const otherWin = { name: 'attacker' };

  const sandbox = {
    URLSearchParams,
    location: { search: '?conversationId=test-conv' },
    document: {
      documentElement: rootEl,
      body: bodyEl,
    },
    getComputedStyle: () => makeStyle(),
    window: null,
  };
  sandbox.window = {
    parent: parentWin,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
  };
  sandbox.window.window = sandbox.window;

  const preloadCode = fs.readFileSync(path.join(rootDir, 'board/preload.js'), 'utf8');
  vm.runInNewContext(preloadCode, sandbox, { filename: 'board/preload.js' });

  const msgHandlers = listeners.get('message') || [];
  assert.equal(msgHandlers.length, 1, 'preload.js registers message listener');

  // Reject message not from window.parent
  for (const fn of msgHandlers) {
    fn({
      source: otherWin,
      data: {
        type: 'dsh-swarm-theme',
        theme: 'dark',
        tokens: { '--background': '#111111', '--foreground': '#eeeeee' },
      },
    });
  }
  assert.equal(rootEl.dataset.theme, undefined, 'must ignore message not from window.parent');
  assert.equal(rootEl.style.getPropertyValue('--background'), '', 'must not apply CSS vars from untrusted source');

  // Accept dsh-swarm-theme from window.parent
  for (const fn of msgHandlers) {
    fn({
      source: parentWin,
      data: {
        type: 'dsh-swarm-theme',
        theme: 'dark',
        tokens: { '--background': 'rgba(0, 0, 0, 0)', '--foreground': '#eef1f5' },
      },
    });
  }
  assert.equal(rootEl.dataset.theme, 'dark', 'must set data-theme from window.parent');
  assert.equal(rootEl.style.getPropertyValue('--background'), 'rgba(0, 0, 0, 0)');
  assert.equal(rootEl.style.getPropertyValue('--foreground'), '#eef1f5');
}

// ---------------------------------------------------------------------------
// 3. app.js: no sidecarFetch, syncScheme with transparent bg, openMemberDrawer,
//    resetSwarm, and keydown guard when drawer is open
// ---------------------------------------------------------------------------
{
  const appSource = fs.readFileSync(path.join(rootDir, 'board/app.js'), 'utf8');
  assert.equal(/\bsidecarFetch\b/.test(appSource), false, 'app.js must not reference undefined sidecarFetch');

  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeElement('div', id));
    return els.get(id);
  };
  for (const id of [
    'loading', 'board', 'empty', 'empty-body', 'live', 'live-label', 'swarm-title', 'swarm-meta',
    'tab-count-feed', 'tab-count-members', 'agents', 'f-agent', 'f-mention', 'f-search',
    'f-channel-wrap', 'f-channel', 'channel-tabs', 'f-toggle', 'filters', 'feed', 'f-autoscroll',
    'jump-latest', 'graph', 'replay-slider', 'replay-play', 'replay-live', 'replay-start',
    'replay-back', 'replay-fwd', 'replay-label', 'replay-caption', 'replay-speed', 'replay-timing',
    'raw-meta', 'raw', 'tabbtn-overview', 'tabbtn-graph', 'tabbtn-raw', 'raw-btn-view',
    'ov-status', 'ov-system', 'ov-notice', 'ov-footer', 'ov-open-coord', 'ov-ack',
    'tab-badge-overview', 'ov-label', 'ov-frame', 'ov-plain', 'tab-overview', 'ov-mode',
    'toast', 'g-all', 'g-hide-inactive', 'raw-copy', 'raw-copy-label', 'mdr-close',
    'member-drawer', 'mdr-title', 'mdr-sub', 'mdr-body', 'mdr-cnt-res', 'mdr-cnt-men',
    'mdr-cnt-tr', 'mdr-filter-btn', 'tab-feed',
  ]) {
    getEl(id);
  }
  const ovLabelText = makeElement('span');
  ovLabelText.classList.add('ov-label-text');
  getEl('ov-label').querySelector = (sel) => (sel === '.ov-label-text' ? ovLabelText : null);
  const toolbarEl = makeElement('div');
  getEl('tab-feed').querySelector = (sel) => (sel === '.toolbar' ? toolbarEl : null);
  const headerEl = makeElement('header');
  const mainEl = makeElement('main');
  const tabsEl = makeElement('div');

  const docListeners = new Map();
  const winListeners = new Map();
  const rootEl = {
    dataset: { theme: 'light' },
    style: makeStyle(),
    appendChild: () => {},
  };
  let probeColor = 'rgba(0, 0, 0, 0)';
  const fetchCalls = [];

  const sandbox = {
    URLSearchParams,
    URL,
    CSS: { escape: (s) => String(s) },
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Error,
    console: { warn: () => {}, log: () => {} },
    history: {},
    location: { search: '?conversationId=conv-1' },
    navigator: { userActivation: { isActive: false }, clipboard: { writeText: async () => {} } },
    performance: { now: () => 0 },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({
      color: probeColor,
      paddingBottom: '0px',
      getPropertyValue: () => '',
    }),
    document: {
      hidden: false,
      activeElement: null,
      documentElement: rootEl,
      body: { scrollHeight: 400 },
      getElementById: (id) => getEl(id),
      createElement: (tag) => makeElement(tag),
      querySelector: (sel) => {
        if (sel === '.header') return headerEl;
        if (sel === '.main') return mainEl;
        if (sel === '.tabs') return tabsEl;
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    },
    window: null,
  };
  sandbox.window = {
    innerHeight: 800,
    scrollY: 0,
    scrollTo: () => {},
    open: () => {},
    getSelection: () => '',
    SwarmHive: {
      update: () => {},
      hooks: {},
    },
    sidecar: {
      conversationId: 'conv-1',
      fetch: async (url) => {
        fetchCalls.push(url);
        if (String(url).startsWith('/api/swarm')) {
          return {
            ok: true,
            json: async () => ({
              swarm: 'swarm-1',
              etag: 'e1',
              title: 'Test Swarm',
              members: [
                { name: 'coordinator', role: 'coordinator', status: 'waiting', posts: 1 },
                { name: 'worker-1', role: 'worker', status: 'working', posts: 1 },
              ],
              messages: [
                { seq: 1, agent: 'coordinator', text: 'hello @worker-1', mentions: ['worker-1'], ts: Date.now() },
                { seq: 2, agent: 'worker-1', text: 'on it #1', mentions: [], ts: Date.now() },
              ],
              head: 2,
              graphTab: true,
              rawTab: true,
            }),
          };
        }
        if (String(url).startsWith('/api/member')) {
          return {
            ok: true,
            json: async () => ({
              ok: true,
              member: { name: 'worker-1', role: 'worker', status: 'working' },
              messages: [{ seq: 2, agent: 'worker-1', text: 'on it #1', ts: Date.now() }],
              mentions: [],
              transcript: [{ type: 'tool', status: 'done', text: 'checked file', tools: ['read'] }],
            }),
          };
        }
        return { ok: true, text: async () => '', json: async () => ({}) };
      },
    },
    addEventListener: (ev, fn) => {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
  };
  sandbox.window.window = sandbox.window;
  sandbox.fetch = sandbox.window.sidecar.fetch;

  const instrumentedApp = appSource.replace(
    /\}\)\(\);\s*$/,
    'window.__test = { syncScheme, openMemberDrawer, resetSwarm, state, replay, drawer }; })();'
  );
  vm.runInNewContext(instrumentedApp, sandbox, { filename: 'board/app.js' });

  // Wait a microtask for initial poll() to complete
  await new Promise((r) => setTimeout(r, 10));

  const api = sandbox.window.__test;

  // Transparent background must NOT overwrite dataset.theme === 'light' to 'dark'
  assert.equal(rootEl.dataset.theme, 'light', 'syncScheme must preserve light theme when --background is rgba(0, 0, 0, 0)');

  // Opaque dark background SHOULD set dark
  probeColor = 'rgb(18, 20, 24)';
  api.syncScheme();
  assert.equal(rootEl.dataset.theme, 'dark', 'syncScheme must set dark for opaque dark background');

  // Transparent again must preserve dark
  probeColor = 'rgba(0, 0, 0, 0)';
  api.syncScheme();
  assert.equal(rootEl.dataset.theme, 'dark', 'syncScheme must ignore transparent background');

  // openMemberDrawer must fetch /api/member without ReferenceError and populate transcript
  await api.openMemberDrawer('worker-1');
  assert.ok(
    fetchCalls.some((u) => u.includes('/api/member?conversationId=swarm-1&member=worker-1')),
    'openMemberDrawer must fetch /api/member'
  );
  assert.equal(getEl('mdr-cnt-tr').textContent, '1', 'openMemberDrawer must populate transcript count');

  // Keydown Space/ArrowLeft/ArrowRight must NOT trigger replay when drawer is open
  api.state.tab = 'graph';
  api.replay.idx = 1;
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'ArrowRight', preventDefault: () => {}, target: { matches: () => false } });
  }
  assert.equal(api.replay.idx, 1, 'keydown replay shortcut must be blocked while drawer is open');

  // Escape closes drawer
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault: () => {}, target: { matches: () => false } });
  }
  assert.equal(api.drawer.member, null, 'Escape must close member drawer');

  // resetSwarm clears #f-search and .set on #f-agent & #f-mention
  getEl('f-search').value = 'foo';
  getEl('f-agent').value = 'worker-1';
  getEl('f-agent').classList.add('set');
  getEl('f-mention').value = 'coordinator';
  getEl('f-mention').classList.add('set');
  api.resetSwarm('swarm-2');
  assert.equal(getEl('f-search').value, '', 'resetSwarm must clear #f-search');
  assert.equal(getEl('f-agent').classList.contains('set'), false, 'resetSwarm must remove .set on #f-agent');
  assert.equal(getEl('f-mention').classList.contains('set'), false, 'resetSwarm must remove .set on #f-mention');
}

console.log('PASS: dsh-swarm-agy frontend tests');
