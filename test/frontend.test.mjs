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
    removeAttribute: () => {},
    hasAttribute: () => false,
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
  const openedSessions = [];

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
      ui: { toggleConversation: (id) => openedSessions.push(id) },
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
    'window.__test = { syncScheme, openMemberDrawer, openConversation, resetSwarm, state, replay, drawer }; })();'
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

  api.state.snap.members[1].conversation_id = 'worker-session';
  api.state.snap.members[1].local = false;
  api.openConversation('worker-session');
  assert.deepEqual(openedSessions, [], 'remote member must never navigate to local session');
  assert.equal(api.drawer.member, 'worker-1', 'remote member must not replace existing drawer');
  api.state.snap.members[1].local = true;
  api.openConversation('worker-session');
  assert.deepEqual(openedSessions, ['worker-session'], 'local member navigates to its DSH session');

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

// ---------------------------------------------------------------------------
// 4. Client bridge: only the mounted same-origin board opens known DSH sessions
// ---------------------------------------------------------------------------
{
  const sandbox = {
    window: { addEventListener: () => {} },
    document: { createElement: () => ({ getContext: () => ({ fillRect() {}, clearRect() {} }) }) },
    location: { search: '' },
  };
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'board/hive.js'), 'utf8'), sandbox);
  const html = sandbox.window.SwarmHive.flightHtml({
    members: { coordinator: { status: 'waiting' }, alpha: { status: 'working' }, beta: { status: 'waiting' }, gamma: { status: 'waiting' }, delta: { status: 'waiting', killed: true } },
    links: [{ from: 'coordinator', to: 'alpha' }, { from: 'beta', to: 'gamma' }],
  });
  assert.equal((html.match(/class="o2-mav bee/g) || []).length, 4, 'flight excludes killed workers');
  assert.equal((html.match(/<path id="o2-onb-p/g) || []).length, 2, 'flight renders only actual graph links');
  assert.ok(html.includes('M254 98 C254 98 254 154 254 154'), 'worker-to-worker link follows node positions');
  assert.equal((html.match(/data-state="working"/g) || []).length, 2, 'only working worker flaps wings');
  assert.ok(html.includes('data-open-member="beta"'), 'task preview opens member detail');
  assert.ok(html.includes('Menunggu'), 'idle bee has visible non-loading label');
  assert.equal((html.match(/<animateMotion/g) || []).length, 0, 'idle graph has no perpetual loading dots');
  assert.ok(!html.includes('aria-hidden="true" style="width:'), 'clickable bee stage is exposed to assistive technology');
}

{
  let plugin;
  let boardComponent;
  let settingsComponent;
  let boardRef;
  const listeners = new Map();
  const opened = [];
  const filesOpened = [];
  const replies = [];
  const frame = { postMessage: (...args) => replies.push(args) };
  const React = {
    createElement: (component, props, ...children) => ({ component, props, children }),
    Fragment: 'fragment',
    useEffect: (fn) => { if (!listeners.has('effect')) listeners.set('effect', []); listeners.get('effect').push(fn); },
    useRef: () => (boardRef = { current: { contentWindow: frame } }),
    useState: (value) => [value, () => {}],
    useCallback: (fn) => fn,
  };
  const sandbox = {
    React,
    URL,
    fetch: async () => ({ ok: true, json: async () => ({ id: 'swarm-1', allowedFiles: { '/tmp/allowed file.md': 'file:///tmp/allowed%20file.md' } }) }),
    window: {
      location: { origin: 'http://127.0.0.1:49248' },
      __ModuleLoader__: { load: ({ factory }) => { plugin = factory((name) => {
        assert.equal(name, 'react');
        return React;
      }); } },
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type, fn) => { if (listeners.get(type) === fn) listeners.delete(type); },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'lib/client.js'), 'utf8'), sandbox);
  plugin.apply({
    get: (name) => name === 'uiWorkspace' ? { openSession: (id) => opened.push(id) } :
      name === 'sessions' ? { list: { getSnapshot: () => ({ byId: { 'known-session': {} } }) } } :
      name === 'sidebarRight' ? { openResourceIn: (...args) => filesOpened.push(args) } : undefined,
    effect: (fn) => fn(),
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject: (_key, fn) => fn(),
       register: (entry, component) => {
         if (entry.name === 'sidebar.right.pane.tab') boardComponent = component;
         if (entry.name === 'settings.section' && entry.id === 'dsh-swarm-agy') settingsComponent = component;
         return () => {};
       },
    },
  });
  assert.ok(boardComponent, 'board tab registered');
  assert.ok(settingsComponent, 'Swarm Agy has its own visible DSH Settings section');
  const wrapped = boardComponent({ sessionId: 'known-session', useTabInfo: () => ({ tab: { visible: false } }) });
  wrapped.component(wrapped.props);
  const dispose = listeners.get('effect')[0]();
  const message = listeners.get('message');
  assert.ok(message, 'board registers parent message handler');
  message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-open-conv', conversationId: 'known-session' } });
  assert.deepEqual(opened, ['known-session']);
  message({ origin: 'https://evil.example', source: frame, data: { type: 'dsh-swarm-open-conv', conversationId: 'known-session' } });
  message({ origin: sandbox.window.location.origin, source: {}, data: { type: 'dsh-swarm-open-conv', conversationId: 'known-session' } });
  assert.deepEqual(opened, ['known-session'], 'foreign origin/frame cannot navigate');
  message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-open-conv', conversationId: 'agy-only' } });
  assert.equal(replies.at(-1)[0].type, 'dsh-swarm-open-unavailable', 'unknown session returns drawer fallback');
  await message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-aux-pane', opts: { tabType: 'fileView', uri: 'file:///tmp/allowed%20file.md', conversationId: 'swarm-1' } } });
  assert.equal(filesOpened.length, 1, 'valid file opens in native sidebar');
  assert.equal(filesOpened[0][0], 'known-session');
  assert.ok(filesOpened[0][1].includes('/tmp/allowed%20file.md'));
  await message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-aux-pane', opts: { tabType: 'fileView', uri: 'file:///tmp/not-allowed.md', conversationId: 'swarm-1' } } });
  assert.equal(filesOpened.length, 1, 'file outside current snapshot cannot open sidebar');
  await message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-aux-pane', opts: { tabType: 'fileView', uri: 'file:///tmp/allowed%20file.md', conversationId: 'swarm-other' } } });
  assert.equal(filesOpened.length, 1, 'wrong swarm cannot reuse an allowed file');
  await message({ origin: sandbox.window.location.origin, source: frame, data: { type: 'dsh-swarm-aux-pane', opts: { tabType: 'fileView', uri: 'https://evil.example/' } } });
  assert.equal(filesOpened.length, 1, 'non-file URI cannot open sidebar');
  assert.equal(replies.at(-1)[0].type, 'dsh-swarm-file-unavailable', 'unsupported file action is explicit');
  let releaseFetch;
  sandbox.fetch = () => new Promise((resolve) => { releaseFetch = resolve; });
  const pending = message({ origin: sandbox.window.location.origin, source: frame,
    data: { type: 'dsh-swarm-aux-pane', opts: { tabType: 'fileView', uri: 'file:///tmp/allowed%20file.md', conversationId: 'swarm-1' } } });
  assert.equal(typeof releaseFetch, 'function', 'delayed request reaches live file validation');
  dispose();
  releaseFetch({ ok: true, json: async () => ({ id: 'swarm-1', allowedFiles: { '/tmp/allowed file.md': 'file:///tmp/allowed%20file.md' } }) });
  await pending;
  assert.equal(filesOpened.length, 1, 'unmounted board must not open file after pending validation');
  assert.equal(listeners.has('message'), false, 'listener disposed on unmount');
}

// Regression: a task title is a <span> inside the task <button>. While the
// button was `display: block`, that span stayed inline, so `overflow: hidden`
// did nothing and long titles painted over the "In review" pill and the bee
// chips, then ran past the thread card. The button must be a flex container and
// the title a shrinkable, clipped flex item.
{
  const css = fs.readFileSync(path.join(rootDir, 'board', 'hive.css'), 'utf8');
  const rule = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `missing rule ${selector}`);
    return css.slice(start, css.indexOf('}', start));
  };
  const decl = (selector, prop) => {
    const m = rule(selector).match(new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+)`));
    return m && m[1].trim();
  };
  assert.equal(decl('.pane .o2-task-open', 'display'), 'flex', 'task button must be a flex container');
  assert.equal(decl('.pane .o2-task-open', 'min-width'), '0', 'task button must shrink inside its row');
  assert.equal(decl('.pane .o2-tt', 'min-width'), '0', 'task title must be allowed to shrink');
  assert.equal(decl('.pane .o2-tt', 'overflow'), 'hidden', 'task title must clip, not paint over neighbours');
  assert.equal(decl('.pane .o2-tt', 'text-overflow'), 'ellipsis');
  assert.equal(decl('.pane .o2-tt', 'white-space'), 'nowrap');
  assert.equal(decl('.pane .o2-th', 'overflow'), 'hidden', 'thread card must not spill outside the pane');
}

console.log('PASS: dsh-swarm-agy frontend tests');
