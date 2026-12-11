// Parity with the original Antigravity swarm_board sidecar.
//
// The plugin now ships the sidecar's own frontend and data layer verbatim, so
// parity is provable by byte comparison (when the sidecar is installed) and by
// the behaviour of the routes the frontend actually calls. Those assertions
// still mean something on a machine without the sidecar: they pin the contract
// the copied frontend depends on.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const board = (f) => path.join(rootDir, 'board', f);
const SIDECAR = path.join(
  os.homedir(),
  '.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board',
);
const haveSidecar = fs.existsSync(path.join(SIDECAR, 'app.js'));
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// --- 1. Frontend and data layer are the sidecar's own files -----------------
// index.html is the only file allowed to differ: the sidecar is served from
// `/`, DSH serves the pane from `/swarm-agy/`, so asset paths drop the leading
// slash. preload.js is DSH's own (the sidecar has none): it provides the host
// bridge and rewrites /api/* to ./api/*. Everything else must be identical.
const IDENTICAL = ['app.js', 'hive.js', 'hive.css', 'styles.css', 'gif.js', 'narrator_bootstrap.js', 'channels.mjs'];
if (haveSidecar) {
  for (const f of IDENTICAL) {
    assert.equal(sha(board(f)), sha(path.join(SIDECAR, f)), `${f} must be byte-identical to the sidecar`);
  }
  // board_cache.mjs is copied verbatim too (it is the shared cache/paging layer).
  assert.equal(sha(board('board_cache.mjs')), sha(path.join(SIDECAR, 'board_cache.mjs')));
  const norm = (p) => fs.readFileSync(p, 'utf8').replace(/(src|href)="\/(?!\/)/g, '$1="./');
  assert.equal(norm(board('index.html')), norm(path.join(SIDECAR, 'index.html')),
    'index.html must match the sidecar apart from relative asset paths');
}
{
  const html = fs.readFileSync(board('index.html'), 'utf8');
  // Every asset the pane loads must resolve under /swarm-agy/.
  const abs = [...html.matchAll(/(?:src|href)="\/(?!\/)/g)];
  assert.equal(abs.length, 0, 'index.html must not use root-absolute asset paths');
  for (const f of ['preload.js', 'gif.js', 'hive.js', 'app.js', 'styles.css', 'hive.css']) {
    assert.ok(html.includes(`"./${f}"`), `index.html must load ./${f}`);
  }
  assert.ok(html.indexOf('./gif.js') < html.indexOf('./app.js'), 'gif.js must load before app.js');
}

// --- 2. The sidecar backend runs under DSH with only a shim -----------------
function pathToFileURL(p) {
  return new URL(`file://${p}`);
}

// The route module resolves its swarm root at import time (exactly like the
// sidecar), so the fixture root has to exist before it is imported.
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-parity-'));
const prevRoot = process.env.DSH_SWARM_ROOT;
process.env.DSH_SWARM_ROOT = fixtureRoot;

const { routes, pageHtml } = await import(pathToFileURL(board('sidecar_main.mjs')));
{
  for (const r of ['/api/swarm', '/api/swarm/raw', '/api/swarm/messages', '/api/frame']) {
    assert.ok(routes.has(r), `sidecar route ${r} must be registered`);
  }
  assert.equal(typeof pageHtml(), 'string', 'pageHtml must serve index.html');
  // The shim's Response must carry body + contentType so the router can send it.
  const { Response, SidecarApp } = await import(pathToFileURL(board('sidecar_sdk.mjs')));
  const app = new SidecarApp();
  app.api('/x', () => new Response('hi', { contentType: 'text/plain', headers: { a: 'b' } }));
  const out = app.routes().get('/x')({});
  assert.equal(out.body, 'hi');
  assert.equal(out.contentType, 'text/plain');
  assert.deepEqual(out.headers, { a: 'b' });
}

// --- 3. Route contract: id validation, layout, delta, tail, paging ----------
{
  const tmp = fixtureRoot;
  const sid = 'parity-swarm-1796099999';
  const dir = path.join(tmp, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'members.json'), JSON.stringify({
    title: 'Parity Board',
    members: { coordinator: { role: 'coordinator' }, alpha: { role: 'worker' }, monitor: { role: 'monitor' } },
  }));
  const posts = [
    'kickoff @alpha do the thing',
    'alpha: started',
    'alpha: half way',
    'alpha: done, see @coordinator',
    'coordinator: thanks',
  ];
  fs.writeFileSync(path.join(dir, 'board.jsonl'), posts
    .map((text, i) => JSON.stringify({ seq: i + 1, agent: i === 0 || i === 4 ? 'coordinator' : 'alpha', text, time: '2026-12-11 09:00:0' + i }))
    .join('\n') + '\n');

  try {
    const swarm = routes.get('/api/swarm');
    const base = { conversationId: sid };

    const full = swarm({ ...base, omitRaw: '1' });
    assert.equal(full.swarm, sid);
    assert.equal(full.title, 'Parity Board');
    assert.equal(full.messages.length, 5);
    assert.equal(full.raw, undefined, 'omitRaw must drop raw');
    assert.equal(typeof full.rosterKey, 'string', 'rosterKey is part of the delta contract');
    assert.equal(full.builtinOverview, true, 'tabs default on under DSH');
    assert.equal(full.graphTab, true);
    assert.equal(full.rawTab, true);

    // Works with the CLI's slug ids (Antigravity only allowed hex uuids).
    const slug = swarm({ conversationId: 'my-swarm_01' });
    assert.equal(slug.swarm === null || typeof slug.swarm === 'string', true);

    // tail=N omits an older prefix and reports where the slice starts.
    const tail = swarm({ ...base, tail: 2 });
    assert.equal(tail.messages.length, 2);
    assert.equal(tail.messagesOffset, 3);
    assert.equal(tail.totalMessages, 5);

    // A delta poll returns only appended posts.
    const delta = swarm({
      ...base, omitRaw: '1', since: full.messages.at(-1).seq, known: full.messages.length, rosterKey: full.rosterKey,
    });
    assert.equal(delta.delta, true);
    assert.equal(delta.messages.length, 0);

    // Paged history joins the omitted prefix back on.
    const earlier = routes.get('/api/swarm/messages')({
      conversationId: sid, rosterKey: tail.rosterKey, before: tail.messagesOffset, beforeSeq: tail.messages[0].seq, limit: 2,
    });
    assert.equal(earlier.stale, undefined, 'a matching rosterKey must not be treated as stale');
    assert.equal(earlier.offset, 1);
    assert.equal(earlier.messages.length, 2);

    // A mismatched rosterKey is refused rather than mis-joined.
    const stale = routes.get('/api/swarm/messages')({
      conversationId: sid, rosterKey: 'nope', before: 3, beforeSeq: tail.messages[0].seq, limit: 2,
    });
    assert.equal(stale.stale, true);

    // Raw tab payload still reads the files.
    const raw = routes.get('/api/swarm/raw')(base);
    assert.ok(raw.raw.board.includes('kickoff'), 'raw.board must carry board.jsonl');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (prevRoot === undefined) delete process.env.DSH_SWARM_ROOT; else process.env.DSH_SWARM_ROOT = prevRoot;
console.log('PASS: dsh-swarm-agy parity (sidecar verbatim + route contract)');