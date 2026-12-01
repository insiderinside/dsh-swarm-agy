import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  allowedFilesOf,
  brainRoot,
  getFrameData,
  getMemberDetail,
  getSwarmData,
  listAvailableSwarms,
  localConversation,
  readView,
} from '../board/backend.mjs';
import { mentionsOf } from '../board/channels.mjs';
import { isTrustedRequest } from '../lib/index.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = new URL('../bin/swarm-cli.mjs', import.meta.url).pathname;

// 1. Existing smoke tests
const swarms = listAvailableSwarms();
assert.ok(Array.isArray(swarms), 'listAvailableSwarms must return an array');

const demo = getSwarmData({ conversationId: '__demo__' });
assert.equal(demo.swarm, '__demo__');
assert.equal(demo.title, 'agy swarm · Demo Preview');
assert.ok(Array.isArray(demo.members) && demo.members.length === 4, 'demo has 4 members');
assert.ok(Array.isArray(demo.messages) && demo.messages.length === 4, 'demo has 4 messages');
assert.equal(demo.graphTab, true);
assert.equal(demo.rawTab, true);

const demoCached = getSwarmData({ conversationId: '__demo__', etag: demo.etag });
assert.equal(demoCached.unchanged, true);

const emptyFrame = getFrameData({});
assert.equal(emptyFrame.status, 404);

// 2. channels.mjs mentionsOf accuracy & word boundary
{
  const r1 = mentionsOf('Hi @coordinator-2 and foo@coordinator, check @all!', ['coordinator', 'coordinator-2', 'worker']);
  assert.deepEqual(r1.mentions, ['coordinator-2']);
  assert.equal(r1.all, true);

  // Copy-prefix rule: @coordinator matches coordinator and coordinator-2; @worker matches worker-2
  const r2 = mentionsOf('Ping @coordinator. Also @worker.', ['coordinator', 'coordinator-2', 'worker-2']);
  assert.deepEqual(r2.mentions, ['coordinator', 'coordinator-2', 'worker-2']);
  assert.equal(r2.all, false);
}

// 3. isTrustedRequest IPv6 & trustedHosts
{
  assert.equal(isTrustedRequest({ headers: { host: '[::1]:49248' } }, {}), true);
  assert.equal(isTrustedRequest({ headers: { host: '127.0.0.1:49248' } }, {}), true);
  assert.equal(isTrustedRequest({ headers: { host: 'localhost:3000' } }, {}), true);
  assert.equal(isTrustedRequest({ headers: { host: 'evil.example:49248' } }, {}), false);
  assert.equal(isTrustedRequest({ headers: {} }, {}), false);
  assert.equal(
    isTrustedRequest(
      { headers: { host: 'myhost.local:49248' } },
      { root: { webStartup: { trustedHosts: ['myhost.local'] } } }
    ),
    true
  );
}

// 4. getMemberDetail __demo__ edge cases (@coordinator vs @coordinator-2)
{
  const dCoord = getMemberDetail({ conversationId: '__demo__', member: 'coordinator' });
  assert.equal(dCoord.ok, true);
  assert.equal(dCoord.swarm, '__demo__');
  // Demo has @coordinator (seq 3) and @all (seq 4)
  assert.deepEqual(dCoord.mentions.map((m) => m.seq), [3, 4]);

  // coordinator-2 is not a demo member, but word-boundary / copy-prefix must not crash and must not match substring
  const dCoord2 = getMemberDetail({ conversationId: '__demo__', member: 'coordinator-2' });
  assert.equal(dCoord2.ok, true);
  assert.equal(dCoord2.member, null);
  assert.deepEqual(dCoord2.mentions.map((m) => m.seq), [3, 4]);
}

// 5. Isolated DSH_SWARM_ROOT tests: brainRoot, readView, allowedFilesOf, localConversation, early-ETag, non-UUID swarm, CLI
const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-swarm-test-'));
const prevDshRoot = process.env.DSH_SWARM_ROOT;

try {
  process.env.DSH_SWARM_ROOT = tmpRoot;
  assert.equal(brainRoot(tmpRoot), tmpRoot);
  assert.equal(brainRoot('/tmp/agy-app'), '/tmp/agy-app/brain');

  const swarmId = 'custom-swarm-slug-123';
  const sDir = join(tmpRoot, swarmId);
  const narratorConv = `${swarmId}-narrator`;
  const workerConv = `${swarmId}-worker`;
  const reportFile = join(tmpRoot, swarmId, 'report.md');
  mkdirSync(join(tmpRoot, narratorConv, 'swarm_view'), { recursive: true });
  mkdirSync(join(tmpRoot, workerConv, 'logs'), { recursive: true });
  mkdirSync(sDir, { recursive: true });

  writeFileSync(reportFile, '# Report\n');
  writeFileSync(
    join(tmpRoot, narratorConv, 'swarm_view', 'view.json'),
    JSON.stringify({
      status: 'active',
      attention: [{ title: 'Check', actions: [{ type: 'file', target: reportFile }, { type: 'file', target: '/etc/passwd' }] }],
    })
  );
  writeFileSync(
    join(sDir, 'members.json'),
    JSON.stringify({
      title: 'Non-UUID Test Swarm',
      members: {
        coordinator: { conversation_id: swarmId, role: 'coordinator', wake_mode: 'mentions', last_read_seq: 0, killed: false },
        narrator: { conversation_id: narratorConv, role: 'narrator', wake_mode: 'mentions', last_read_seq: 0, killed: false },
        worker: { conversation_id: workerConv, role: 'worker', wake_mode: 'mentions', last_read_seq: 0, killed: false },
      },
    })
  );
  writeFileSync(
    join(sDir, 'board.jsonl'),
    [
      JSON.stringify({ seq: 1, agent: 'coordinator', text: 'Start @worker', time: '2026-12-01 10:00:00' }),
      JSON.stringify({ seq: 2, agent: 'worker', text: '@coordinator done', time: '2026-12-01 10:01:00' }),
    ].join('\n') + '\n'
  );
  writeFileSync(
    join(tmpRoot, workerConv, 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, text: 'go' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [], response: 'Finished task' }),
    ].join('\n') + '\n'
  );

  // readView falls back to <brainRoot(appData)>/<narratorConv>/swarm_view
  const rv = readView(tmpRoot, swarmId, sDir, { conversation_id: narratorConv });
  assert.equal(rv.view.exists, true);
  assert.equal(rv.view.source, 'narrator');
  assert.equal(rv.view.json.status, 'active');

  // allowedFilesOf permits files under brainRoot(tmpRoot) and rejects outside paths
  const allowed = allowedFilesOf(tmpRoot, rv.view.json);
  assert.ok(Object.hasOwn(allowed, reportFile), 'reportFile inside DSH_SWARM_ROOT must be allowed');
  assert.ok(!Object.hasOwn(allowed, '/etc/passwd'), '/etc/passwd must be rejected');

  // localConversation works with DSH_SWARM_ROOT
  assert.equal(localConversation(workerConv), true);
  assert.equal(localConversation('nonexistent-conv-xyz'), false);

  // listAvailableSwarms({ refresh: true }) finds our non-UUID swarm
  const listed = listAvailableSwarms({ refresh: true });
  assert.ok(listed.some((s) => s.id === swarmId), 'non-UUID swarm must be listed');

  // getSwarmData + Early-ETag check
  const snap1 = getSwarmData({ conversationId: swarmId });
  assert.equal(snap1.swarm, swarmId);
  assert.equal(snap1.messages.length, 2);
  assert.ok(snap1.etag);

  const snapCached = getSwarmData({ conversationId: swarmId, etag: snap1.etag });
  assert.equal(snapCached.unchanged, true);
  assert.equal(snapCached.etag, snap1.etag);

  // getMemberDetail for non-UUID swarm
  const md = getMemberDetail({ conversationId: swarmId, member: 'worker' });
  assert.equal(md.ok, true);
  assert.equal(md.swarm, swarmId);
  assert.equal(md.messages.length, 1);
  assert.equal(md.mentions.length, 1);
  assert.equal(md.transcript.length, 2);

  // CLI tests
  const cliEnv = { ...process.env, DSH_SWARM_ROOT: tmpRoot };

  // Path traversal rejected
  const badRes = spawnSync(process.execPath, [CLI_PATH, 'init', '../../tmp/bad', 'Evil'], { env: cliEnv, encoding: 'utf-8' });
  assert.notEqual(badRes.status, 0, 'path traversal swarmId must fail');

  // read on non-existent swarm must not create directory
  const ghostId = 'ghost-swarm-nope';
  const readGhost = spawnSync(process.execPath, [CLI_PATH, 'read', ghostId], { env: cliEnv, encoding: 'utf-8' });
  assert.equal(readGhost.status, 0);
  assert.equal(existsSync(join(tmpRoot, ghostId)), false, 'read must not mkdirSync');

  // kill missing member must fail
  const killMissing = spawnSync(process.execPath, [CLI_PATH, 'kill', swarmId, 'no-such-member'], { env: cliEnv, encoding: 'utf-8' });
  assert.notEqual(killMissing.status, 0, 'kill missing member must exit non-zero');

  // Parallel posts produce sequential seq without duplicates
  const cliSwarm = 'cli-parallel-swarm';
  const initRes = spawnSync(process.execPath, [CLI_PATH, 'init', cliSwarm, 'Parallel Test'], { env: cliEnv, encoding: 'utf-8' });
  assert.equal(initRes.status, 0);

  const postPromises = Array.from({ length: 6 }, (_, i) =>
    execFileAsync(process.execPath, [CLI_PATH, 'post', cliSwarm, 'coordinator', `msg-${i}`], { env: cliEnv })
  );
  const postResults = await Promise.all(postPromises);
  const seqs = postResults.map((r) => JSON.parse(r.stdout).entry.seq).sort((a, b) => a - b);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6], 'parallel posts must have unique sequential seq');
} finally {
  if (prevDshRoot === undefined) delete process.env.DSH_SWARM_ROOT;
  else process.env.DSH_SWARM_ROOT = prevDshRoot;
  rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('PASS: dsh-swarm-agy backend & CLI tests');
