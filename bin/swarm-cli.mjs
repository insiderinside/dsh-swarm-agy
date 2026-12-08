#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9_-]{2,}$/i;
const VALID_CMDS = new Set(['init', 'add', 'post', 'kill', 'read', 'status', 'doctor']);
const USAGE = {
  init: 'Sintaks: swarm-agy init <swarmId> "Judul tugas"',
  add: 'Sintaks: swarm-agy add <swarmId> <nama> [role] [model]',
  post: 'Sintaks: swarm-agy post <swarmId> <agent> "teks progres"',
  kill: 'Sintaks: swarm-agy kill <swarmId> <nama>',
  read: 'Sintaks: swarm-agy read <swarmId>',
  status: 'Sintaks: swarm-agy status <swarmId>',
  doctor: 'Sintaks: swarm-agy doctor',
};
const WRITE_CMDS = new Set(['init', 'add', 'post', 'kill']);
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

const [, , cmd, swarmId = 'dsh-swarm-default', ...rest] = process.argv;
if (!cmd || !VALID_CMDS.has(cmd)) {
  console.error(cmd ? `Unknown command: ${cmd}` : 'Usage: swarm-cli.mjs <init|add|post|kill|read> <swarmId> ...');
  process.exit(1);
}

if (!ID_RE.test(swarmId)) {
  console.error(`Invalid swarmId: ${swarmId}`);
  process.exit(1);
}

// Agents often guess `--flag` style. This CLI is positional only, so reject
// flags loudly instead of silently creating junk titles/members mid-swarm.
const flagAt = rest.findIndex((a, i) => a.startsWith('--') && !(cmd === 'post' && i > 0));
if (flagAt !== -1) {
  console.error(`Flag tidak didukung: ${rest[flagAt]}`);
  console.error(USAGE[cmd]);
  process.exit(1);
}

const swarmRoot = process.env.DSH_SWARM_ROOT || join(homedir(), '.dsh', 'brain', 'swarm');
const dir = join(swarmRoot, swarmId);
if (WRITE_CMDS.has(cmd)) {
  mkdirSync(dir, { recursive: true });
}

const membersPath = join(dir, 'members.json');
const boardPath = join(dir, 'board.jsonl');
const lockPath = join(dir, '.swarm.lock');

function withLock(fn) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd = -1;
  while (true) {
    try {
      fd = openSync(lockPath, 'wx');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock: ${lockPath}`);
      }
      sleepMs(5);
    }
  }
  try {
    closeSync(fd);
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {}
  }
}

function loadMembers() {
  try {
    return JSON.parse(readFileSync(membersPath, 'utf-8'));
  } catch {
    return { title: `Swarm ${swarmId}`, members: {} };
  }
}

function saveMembers(data) {
  const tmpPath = `${membersPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  renameSync(tmpPath, membersPath);
}

function nextSeq() {
  if (!existsSync(boardPath)) return 1;
  const raw = readFileSync(boardPath, 'utf-8');
  let maxSeq = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      const seq = Number(m?.seq);
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    } catch {
      // Ignore malformed trailing line.
    }
  }
  return maxSeq + 1;
}

// Local wall-clock, because the board renders `time` verbatim (UTC showed 7h off).
function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

if (cmd === 'init') {
  const title = rest.join(' ') || `Swarm ${swarmId}`;
  withLock(() => {
    const data = loadMembers();
    data.title = title;
    if (!data.members || typeof data.members !== 'object') data.members = {};
    if (!data.members.coordinator) {
      data.members.coordinator = {
        conversation_id: swarmId,
        model: 'dsh-lead',
        role: 'coordinator',
        wake_mode: 'mentions',
        last_read_seq: 0,
        killed: false,
      };
    }
    saveMembers(data);
    if (!existsSync(boardPath)) writeFileSync(boardPath, '');
  });
  console.log(JSON.stringify({ ok: true, swarmId, dir, title }));
} else if (cmd === 'add') {
  const [name, role = 'worker', model = 'dsh-worker'] = rest;
  if (!name) {
    console.error('Missing member name');
    process.exit(1);
  }
  withLock(() => {
    const data = loadMembers();
    if (!data.members || typeof data.members !== 'object') data.members = {};
    data.members[name] = {
      conversation_id: `${swarmId}-${name}`,
      model,
      role,
      wake_mode: 'mentions',
      last_read_seq: 0,
      killed: false,
    };
    saveMembers(data);
  });
  console.log(JSON.stringify({ ok: true, added: name, role }));
} else if (cmd === 'post') {
  const [agent, ...msgParts] = rest;
  const text = msgParts.join(' ');
  if (!agent || !text) {
    console.error('Missing agent or message');
    process.exit(1);
  }
  const entry = withLock(() => {
    const item = { seq: nextSeq(), agent, text, time: nowStr() };
    appendFileSync(boardPath, JSON.stringify(item) + '\n');
    return item;
  });
  console.log(JSON.stringify({ ok: true, entry }));
} else if (cmd === 'kill') {
  const [name] = rest;
  if (!name) {
    console.error('Missing member name');
    process.exit(1);
  }
  const killed = withLock(() => {
    const data = loadMembers();
    if (!data.members?.[name]) return false;
    data.members[name].killed = true;
    saveMembers(data);
    return true;
  });
  if (!killed) {
    console.error(`Member not found: ${name}`);
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, killed: name }));
} else if (cmd === 'read') {
  const lines = existsSync(boardPath) ? readFileSync(boardPath, 'utf-8').trim().split('\n').filter(Boolean) : [];
  console.log(lines.join('\n'));
} else if (cmd === 'status') {
  const data = loadMembers();
  const members = Object.entries(data.members || {}).map(([name, m]) => ({
    name,
    role: m?.role || 'worker',
    killed: !!m?.killed,
  }));
  const lines = existsSync(boardPath) ? readFileSync(boardPath, 'utf-8').trim().split('\n').filter(Boolean) : [];
  const entries = [];
  for (const line of lines) {
    try { entries.push(JSON.parse(line)); } catch { /* ignore */ }
  }
  const last = entries.slice(-5);
  console.log(JSON.stringify({
    ok: true,
    swarmId,
    dir,
    exists: existsSync(dir),
    title: data.title || `Swarm ${swarmId}`,
    members: members.length,
    activeMembers: members.filter(m => !m.killed).length,
    entries: entries.length,
    lastSeq: entries.length ? entries[entries.length - 1].seq : 0,
    memberList: members,
    lastEntries: last,
    hint: entries.length === 0
      ? 'Board kosong: pakai `swarm-agy post <swarmId> <agent> "<teks>"` untuk menulis progres.'
      : 'Board terisi: buka tab Swarm Agy atau launcher mengambang untuk melihatnya.',
  }, null, 2));
} else if (cmd === 'doctor') {
  const readable = existsSync(swarmRoot);
  let writable = false;
  try {
    mkdirSync(swarmRoot, { recursive: true });
    const probe = join(swarmRoot, `.probe-${process.pid}.${Date.now()}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    writable = true;
  } catch { writable = false; }
  let swarms = [];
  try {
    swarms = readdirSync(swarmRoot, { withFileTypes: true })
      .filter(d => d.isDirectory() && !d.name.startsWith('.'))
      .map(d => {
        const dirPath = join(swarmRoot, d.name);
        let title = '';
        let members = 0;
        let lastSeq = 0;
        try {
          const data = JSON.parse(readFileSync(join(dirPath, 'members.json'), 'utf-8'));
          title = data?.title || '';
          members = Object.keys(data?.members || {}).length;
        } catch {}
        try {
          const board = readFileSync(join(dirPath, 'board.jsonl'), 'utf-8').trim();
          if (board) {
            const tail = board.split('\n').filter(Boolean).pop();
            lastSeq = Number(JSON.parse(tail)?.seq) || 0;
          }
        } catch {}
        return { id: d.name, title, members, lastSeq };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {}
  const ok = readable && writable;
  console.log(JSON.stringify({
    ok,
    root: swarmRoot,
    readable,
    writable,
    swarmCount: swarms.length,
    swarms: swarms.slice(-20),
    usage: 'swarm-agy init|add|post|read|status|kill <swarmId> ...',
    fix: ok ? null : `Pastikan ${swarmRoot} bisa dibuat dan ditulis oleh user ini.`,
  }, null, 1));
  if (!ok) process.exit(1);
}
