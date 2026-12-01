#!/usr/bin/env node
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9_-]{2,}$/i;
const VALID_CMDS = new Set(['init', 'add', 'post', 'kill', 'read']);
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

function nowStr() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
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
}
