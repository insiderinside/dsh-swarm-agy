// Parity with the original Antigravity swarm_board sidecar. The sidecar is the
// reference: when its copy is present the tests compare behaviour against it
// directly, and the assertions stay meaningful when it is absent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const board = (f) => path.join(rootDir, 'board', f);
const SIDECAR = path.join(
  os.homedir(),
  '.gemini/antigravity/builtin/plugins/swarm/sidecars/swarm_board',
);

// --- 1. The ported files exist and carry the sidecar's public surface -------
{
  const html = fs.readFileSync(board('index.html'), 'utf8');
  // The Graph tab offers both views, hive first, exactly as the sidecar does.
  assert.match(html, /id="gview-hive"[^>]*data-gview="hive"[^>]*class="gview-btn on"/);
  assert.match(html, /id="gview-mentions"[^>]*data-gview="mentions"/);
  assert.match(html, /<div id="hive" data-testid="swarm-hive"><\/div>/);
  // gif.js is a dependency of app.js, so it must load first.
  const gifAt = html.indexOf('./gif.js');
  const appAt = html.indexOf('./app.js');
  assert.ok(gifAt > 0 && appAt > gifAt, 'gif.js must load before app.js');
  assert.match(html, /id="earlier-banner"/);
}

{
  const app = fs.readFileSync(board('app.js'), 'utf8');
  for (const fn of [
    'function graphModel(',
    'function exportGraphGif(',
    'function drawGraphToCanvas(',
    'function canvasTheme(',
    'function roundRectPath(',
    'function gifFilename(',
  ]) assert.ok(app.includes(fn), `app.js must define ${fn}`);
  // The export must not consume the live animation bookkeeping.
  assert.match(app, /opt\.exporting/);
}

{
  const hive = fs.readFileSync(board('hive.js'), 'utf8');
  for (const fn of [
    'function stallBanner(',
    'function hiveStates(',
    'function hiveCells(',
    'function hiveSlots(',
    'function hiveDraw(',
    'function hiveZoom(',
    'function hiveMap(',
  ]) assert.ok(hive.includes(fn), `hive.js must define ${fn}`);
  // Monitor posts are role-worker posts, dropped from `msgs`, so the stall
  // scan has to read the full snapshot or it never finds them.
  assert.match(hive, /Array\.isArray\(snap\.messages\)/);
  // A stall outranks the onboarding splash, matching the sidecar's gate.
  assert.match(hive, /!attention\.length && !stall/);
  assert.ok(hive.includes('window.SwarmHive.map = hiveMap'));
}

// --- 2. hiveSlots: ring geometry, compared with the sidecar -----------------
async function loadHive(fnNames) {
  const src = fs.readFileSync(board('hive.js'), 'utf8');
  // Pull the pure helv functions out by name so they can run without a DOM.
  const ctx = { console, window: { matchMedia: () => ({ matches: false }) }, document: {} };
  vm.createContext(ctx);
  for (const name of fnNames) {
    const re = new RegExp(`\\n  (?:function ${name}\\b|const ${name} = )`, 'm');
    const at = src.search(re);
    assert.ok(at > 0, `missing ${name}`);
    // Brace-match from the first { after the declaration.
    let i = src.indexOf('{', at);
    let depth = 0;
    let end = i;
    for (; end < src.length; end++) {
      if (src[end] === '{') depth++;
      else if (src[end] === '}') { depth--; if (depth === 0) { end++; break; } }
    }
    const chunk = src.slice(at, end);
    vm.runInContext(`${chunk.startsWith('\n') ? chunk : '\n' + chunk}`, ctx);
  }
  return ctx;
}

{
  const ctx = await loadHive(['hiveSlots']);
  // hiveSlots reads the ring tables, which the extractor does not carry.
  const hiveSrc = fs.readFileSync(board('hive.js'), 'utf8');
  vm.runInContext(
    hiveSrc.slice(hiveSrc.indexOf('const HV_RING'), hiveSrc.indexOf('const HV_ASK')),
    ctx,
  );
  const slots = ctx.hiveSlots;
  assert.deepEqual(Array.from(slots(0)), []);
  assert.equal(slots(1).length, 1);
  assert.equal(slots(5).length, 5);
  // Six cells leave the balanced few-ring layout and start the spiral at the
  // centre-adjacent ring; neighbours must never repeat.
  for (const n of [6, 7, 12, 19, 40]) {
    const got = slots(n).map(([q, r]) => `${q},${r}`);
    assert.equal(got.length, n, `hiveSlots(${n}) length`);
    assert.equal(new Set(got).size, n, `hiveSlots(${n}) must not repeat slots`);
  }
  if (fs.existsSync(path.join(SIDECAR, 'hive.js'))) {
    const ref = { console };
    vm.createContext(ref);
    const side = fs.readFileSync(path.join(SIDECAR, 'hive.js'), 'utf8');
    const at = side.indexOf('function hiveSlots');
    let depth = 0, i = side.indexOf('{', at), end = i;
    for (; end < side.length; end++) {
      if (side[end] === '{') depth++;
      else if (side[end] === '}') { depth--; if (depth === 0) { end++; break; } }
    }
    vm.runInContext(
      side.slice(side.indexOf('const HV_RING'), side.indexOf('const HV_ASK')) + '\n' + side.slice(at, end),
      ref,
    );
    for (const n of [1, 2, 3, 4, 5, 6, 7, 12, 19, 40]) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(slots(n))),
        JSON.parse(JSON.stringify(ref.hiveSlots(n))),
        `hiveSlots(${n}) must match the sidecar`,
      );
    }
  }
}

// --- 2b. The board runs in a frame: a blocked download must offer the GIF ---
{
  const app = fs.readFileSync(board('app.js'), 'utf8');
  const html = fs.readFileSync(board('index.html'), 'utf8');
  for (const id of ['gif-modal', 'gif-modal-img', 'gif-modal-open', 'gif-modal-close', 'gif-modal-title', 'gif-modal-meta']) {
    assert.ok(html.includes(`id="${id}"`), `index.html must provide #${id}`);
  }
  assert.ok(app.includes('function isDownloadSandboxed('), 'sandbox probe');
  assert.ok(app.includes('function showGifModal('), 'modal renderer');
  assert.ok(app.includes('function closeGifModal('), 'modal teardown');
  // The export has to branch on it, or a sandboxed frame silently loses the GIF.
  assert.match(app, /isDownloadSandboxed\(\)\)\s*\{\s*\n\s*\/\//);
  // The blob URL is revoked on close, so a second export cannot leak the first.
  assert.match(app, /URL\.revokeObjectURL\(activeGifModalUrl\)/);
}

// --- 3. gifFilename: stable, filesystem-safe slugs --------------------------
{
  const ctx = vm.createContext({ window: {}, document: {} });
  const src = fs.readFileSync(board('app.js'), 'utf8');
  const at = src.indexOf('function gifFilename(');
  let depth = 0, i = src.indexOf('{', at), end = i;
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++;
    else if (src[end] === '}') { depth--; if (depth === 0) { end++; break; } }
  }
  vm.runInContext(src.slice(at, end), ctx);
  assert.equal(ctx.gifFilename('Swarm Agy 100% parity'), 'swarm-agy-100-parity-graph.gif');
  assert.equal(ctx.gifFilename(''), 'swarm-graph.gif');
  assert.equal(ctx.gifFilename('///'), 'swarm-graph.gif');
  assert.ok(!/[/\\]/.test(ctx.gifFilename('a/b/c')), 'no path separators');
}

// --- 3b. fitCanvasText: a long title must not run under the step label -----
{
  const src = fs.readFileSync(board('app.js'), 'utf8');
  const at = src.indexOf('function fitCanvasText(');
  assert.ok(at > 0, 'fitCanvasText must exist');
  let depth = 0, i = src.indexOf('{', at), end = i;
  for (; end < src.length; end++) {
    if (src[end] === '{') depth++;
    else if (src[end] === '}') { depth--; if (depth === 0) { end++; break; } }
  }
  const ctx = vm.createContext({});
  vm.runInContext(src.slice(at, end), ctx);
  // 10px per character, so a 100px budget fits exactly ten characters + ellipsis.
  const fake = { measureText: (t) => ({ width: String(t).length * 10 }) };
  assert.equal(ctx.fitCanvasText(fake, 'short', 100), 'short', 'fits as-is');
  const cut = ctx.fitCanvasText(fake, 'a'.repeat(40), 100);
  assert.ok(cut.endsWith('…'), 'truncated text ends with an ellipsis');
  assert.ok(fake.measureText(cut).width <= 100, 'truncated text fits the budget');
  assert.equal(ctx.fitCanvasText(fake, 'anything', 0), '', 'no budget means no text');
  // Both call sites must use it, or the title/footer can still overflow.
  assert.ok(src.includes('fitCanvasText(ctx, title,'), 'title is fitted');
  assert.ok(src.includes('fitCanvasText(ctx, `${posts} post'), 'footer is fitted');
}

// --- 3c. History paging: the banner must be shown and then stop ------------
{
  const app = fs.readFileSync(board('app.js'), 'utf8');
  // A truncated tail must offer the banner, and the server's hasMore must win
  // once a page is in, or paging either never starts or never stops.
  assert.match(app, /state\.historyHasMore == null \? \(!!s\.truncated \|\| first > 1\)/);
  assert.match(app, /typeof r\?\.hasMore === 'boolean'/);
  // Selecting the feed tab has to evaluate the banner: it is the only path
  // that runs when the board first lands on that tab.
  assert.match(app, /tab === 'feed'\) \{ measureClamps\(\); setEarlierBanner\(null\); \}/);
  // A new swarm must not inherit the old swarm's paging verdict.
  assert.match(app, /state\.historyHasMore = null/);
}

// --- 4. gif.js: the encoder produces a real GIF89a -------------------------
{
  const src = fs.readFileSync(board('gif.js'), 'utf8');
  const ctx = vm.createContext({ window: {}, document: {}, console, setTimeout, Blob: class {} });
  vm.runInContext(src, ctx);
  const Gif = ctx.window.SwarmGif || ctx.SwarmGif;
  assert.ok(Gif && typeof Gif.createEncoder === 'function', 'SwarmGif.createEncoder');
  const w = 4, h = 4;
  const px = new Uint8Array(w * h * 4).fill(200);
  const enc = Gif.createEncoder({ width: w, height: h, sampleFrames: [px], repeat: 0 });
  enc.addFrame(px, 100);
  const bytes = enc.finish();
  assert.ok(bytes.length > 0, 'encoder produced bytes');
  assert.equal(String.fromCharCode(...bytes.slice(0, 6)), 'GIF89a');
  const gifW = bytes[6] | (bytes[7] << 8);
  const gifH = bytes[8] | (bytes[9] << 8);
  assert.equal(gifW, w);
  assert.equal(gifH, h);
  assert.equal(bytes[bytes.length - 1], 0x3b, 'GIF trailer');
}

// --- 5. backend paging + omitRaw ------------------------------------------
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-parity-'));
  const prev = process.env.DSH_SWARM_ROOT;
  process.env.DSH_SWARM_ROOT = root;
  const sid = 'parity-fixture';
  const dir = path.join(root, sid);
  fs.mkdirSync(dir, { recursive: true });
  const member = (role, extra = {}) => ({ role, conversation_id: `${role}-conv`, ...extra });
  fs.writeFileSync(
    path.join(dir, 'members.json'),
    JSON.stringify({
      title: 'Parity fixture',
      members: {
        coordinator: member('coordinator'),
        worker1: member('worker', { wake_mode: 'mentions' }),
      },
    }),
  );
  const lines = [];
  for (let seq = 1; seq <= 12; seq++) {
    const agent = seq === 1 || seq % 3 === 0 ? 'coordinator' : 'worker1';
    lines.push(JSON.stringify({ seq, agent, text: `@${agent === 'coordinator' ? 'worker1' : 'coordinator'} msg ${seq}`, time: '2026-01-01 00:00:00' }));
  }
  fs.writeFileSync(path.join(dir, 'board.jsonl'), lines.join('\n') + '\n');

  const mod = await import(`../board/backend.mjs?parity=${Date.now()}`);
  assert.deepEqual(mod.listAvailableSwarms().map((x) => x.id), [sid]);

  const full = mod.getSwarmData({ conversationId: sid });
  assert.equal(full.messages.length, 12);
  assert.ok('raw' in full, 'full payload keeps raw');

  const slim = mod.getSwarmData({ conversationId: sid, omitRaw: '1', tail: '3' });
  assert.ok(!('raw' in slim), 'omitRaw drops raw');
  assert.equal(slim.messages.length, 3, 'tail keeps the newest 3');
  assert.deepEqual(slim.messages.map((m) => m.seq), [10, 11, 12]);
  assert.equal(slim.truncated, true);

  const page = mod.getEarlierMessages({ conversationId: sid, beforeSeq: '10', limit: '4' });
  assert.deepEqual(page.messages.map((m) => m.seq), [6, 7, 8, 9]);
  assert.equal(page.hasMore, true);
  assert.equal(page.headSeq, 12);

  const first = mod.getEarlierMessages({ conversationId: sid, beforeSeq: '10', limit: '100' });
  assert.equal(first.messages[0].seq, 1);
  assert.equal(first.hasMore, false);

  const raw = mod.getRawFiles({ conversationId: sid });
  assert.ok(raw.raw && typeof raw.raw === 'object', 'getRawFiles returns raw');

  if (prev === undefined) delete process.env.DSH_SWARM_ROOT;
  else process.env.DSH_SWARM_ROOT = prev;
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('PASS: dsh-swarm-agy parity tests');
