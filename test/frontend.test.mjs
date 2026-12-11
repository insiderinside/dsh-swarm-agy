// Frontend contract tests for the sidecar frontend the plugin serves.
//
// Since board/app.js, board/hive.js and the CSS are the original sidecar files,
// these tests do not re-test their internals: they pin the seams the DSH host
// provides — the preload bridge (path rewriting, conversationId, theme), the
// index.html load order, and the settings/route surface the pane depends on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(rootDir, 'board', f), 'utf8');

// --- preload.js: the DSH <-> sidecar bridge ---------------------------------
{
  const calls = [];
  const parentMessages = [];
  const rootProps = new Map();
  const root = {
    dataset: {},
    style: { colorScheme: '', setProperty: (k, v) => rootProps.set(k, v) },
    getAttribute: () => null,
    classList: { contains: () => false },
  };
  const body = { getAttribute: () => null, classList: { contains: () => false } };
  const win = {
    location: { search: '?conversationId=swarm-42' },
    parent: { document: { documentElement: root, body }, postMessage: (m) => parentMessages.push(m) },
    fetch: (url, init) => { calls.push(url); return Promise.resolve({ ok: true }); },
    addEventListener: () => {},
  };
  win.parent !== win;
  const sandbox = {
    window: win,
    document: { documentElement: root, body },
    URLSearchParams,
    location: { search: '?conversationId=swarm-42' },
    getComputedStyle: () => ({ colorScheme: '', getPropertyValue: () => '' }),
  };
  win.window = win;
  vm.runInNewContext(read('preload.js'), sandbox, { filename: 'board/preload.js' });

  const sidecar = win.sidecar;
  assert.equal(sidecar.conversationId, 'swarm-42', 'preload must expose ?conversationId=');

  // app.js calls absolute sidecar paths; under DSH they must stay in-pane.
  sidecar.fetch('/api/swarm?omitRaw=1');
  assert.equal(calls.at(-1), './api/swarm?omitRaw=1', '/api/* must be rewritten relative');
  sidecar.fetch('/narrator_bootstrap.js');
  assert.equal(calls.at(-1), './narrator_bootstrap.js', 'narrator bootstrap must be rewritten');
  sidecar.fetch('https://example.invalid/x');
  assert.equal(calls.at(-1), 'https://example.invalid/x', 'foreign URLs must pass through untouched');

  sidecar.ui.toggleConversation('swarm-9');
  assert.equal(JSON.stringify(parentMessages.at(-1)), JSON.stringify({ type: 'dsh-swarm-open-conv', conversationId: 'swarm-9' }));
  sidecar.ui.toggleAuxPane({ open: true });
  assert.equal(JSON.stringify(parentMessages.at(-1)), JSON.stringify({ type: 'dsh-swarm-aux-pane', opts: { open: true } }));

  // A theme message from the host applies the DSH tokens onto :root.
  let listener = null;
  win.addEventListener = (ev, fn) => { if (ev === 'message') listener = fn; };
  vm.runInNewContext(read('preload.js'), sandbox, { filename: 'board/preload.js' });
  assert.equal(typeof listener, 'function', 'preload must listen for host theme messages');
  listener({ source: win.parent, data: { type: 'dsh-swarm-theme', theme: 'dark', tokens: { '--background': 'rgb(1, 2, 3)' } } });
  assert.equal(root.dataset.theme, 'dark', 'host theme must apply');
  assert.equal(rootProps.get('--background'), 'rgb(1, 2, 3)', 'host tokens must apply');
  // Another window must be ignored.
  listener({ source: { other: true }, data: { type: 'dsh-swarm-theme', theme: 'light', tokens: {} } });
  assert.equal(root.dataset.theme, 'dark', 'messages from other windows must be ignored');
}

// --- index.html: the pane boots the sidecar app in the right order ----------
{
  const html = read('index.html');
  const order = ['./preload.js', './gif.js', './hive.js', './app.js']
    .map((s) => html.indexOf(`src="${s}"`));
  assert.ok(order.every((i) => i > 0), 'all four scripts must be present');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'scripts must load in order preload -> gif -> hive -> app');
  for (const id of ['loading', 'tabbtn-feed', 'tabbtn-members', 'tabbtn-graph', 'tabbtn-raw', 'hive', 'gview-hive', 'gview-mentions', 'gif-modal']) {
    assert.ok(html.includes(`id="${id}"`), `index.html must provide #${id}`);
  }
  assert.match(html, /frame-src 'none'/, 'the pane keeps the sidecar CSP (no frame navigation)');
}

// --- app.js/hive.js: the browser-side seams the host must satisfy -----------
{
  const app = read('app.js');
  // getJson prefers the preload bridge, so the pane works inside the DSH iframe.
  assert.match(app, /window\.sidecar\?\.fetch \? window\.sidecar\.fetch\.bind\(window\.sidecar\) : fetch/);
  // The routes the pane polls.
  for (const r of ['/api/swarm?', '/api/swarm/messages?', '/api/swarm/raw']) {
    assert.ok(app.includes(r), `app.js must call ${r}`);
  }
  assert.ok(app.includes('window.SwarmHive'), 'hive.js must publish window.SwarmHive');
  const hive = read('hive.js');
  assert.ok(hive.includes('map(snap, el, opts) { hiveMap(snap, el, opts); }'), 'SwarmHive must expose map()');
  assert.ok(app.includes("window.SwarmHive.map(s, $('hive')"), 'app.js must mount the hive map');
  assert.ok(read('gif.js').includes('SwarmGif'), 'gif.js must publish the encoder');
}

// --- CSS: the pane must not depend on the host's fonts or variables ---------
{
  const styles = read('styles.css');
  assert.ok(styles.includes('--background'), 'styles.css must define its own tokens');
  assert.ok(!/url\(\s*['"]?\/(?!\/)/.test(styles), 'styles.css must not use root-absolute url()s');
  assert.ok(!/url\(\s*['"]?\/(?!\/)/.test(read('hive.css')), 'hive.css must not use root-absolute url()s');
}

console.log('PASS: dsh-swarm-agy frontend tests');