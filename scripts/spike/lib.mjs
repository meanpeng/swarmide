// Shared helpers for S0 protocol spikes. Dependency-free (Node >= 24).
// Raw captures go to scripts/spike/out/ (gitignored). Only scrubbed copies are
// promoted to packages/kernel/fixtures/protocol/ via scrub().
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, '../..');
export const OUT = path.join(HERE, 'out');
export const FIXTURES = path.join(REPO, 'packages/kernel/fixtures/protocol');
export const HOME = os.homedir();
export const USERNAME = os.userInfo().username;
export const BIN = {
  claude: path.join(HOME, '.local/bin/claude'),
  codex: path.join(HOME, '.npm-global/bin/codex'),
  agy: path.join(HOME, '.local/bin/agy'),
};
fs.mkdirSync(OUT, { recursive: true });

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Make a fresh scratch dir /tmp/swarmide-spike-<tag>-XXXX */
export function scratch(tag, { git = false } = {}) {
  const dir = fs.mkdtempSync(`/tmp/swarmide-spike-${tag}-`);
  if (git) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    fs.writeFileSync(path.join(dir, 'README.md'), '# spike\n');
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=spike', '-c', 'user.email=spike@example.invalid', 'commit', '-qm', 'init'], { cwd: dir });
  }
  return dir;
}

/** Write a minimal MCP config pointing at mini-mcp.mjs; returns {log, nonce, server} */
export function miniMcp(dir) {
  const log = path.join(dir, 'mcp-calls.log');
  const nonce = 'SPIKE-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  const server = {
    command: process.execPath,
    args: [path.join(HERE, 'mini-mcp.mjs'), '--log', log, '--nonce', nonce],
  };
  return { log, nonce, server };
}

/**
 * Spawn a child that speaks newline-delimited JSON on stdio and record every
 * frame (direction, t ms, json) into out/<name>.jsonl.
 */
export function ndjsonProc(name, cmd, args, opts = {}) {
  const t0 = Date.now();
  const rec = fs.createWriteStream(path.join(OUT, `${name}.jsonl`));
  const child = spawn(cmd, args, {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true, // own process group so we can kill the whole tree
  });
  const listeners = new Set();
  const frames = [];
  let stderr = '';
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { msg = { __nonjson: line }; }
    const f = { dir: 'in', t: Date.now() - t0, msg };
    frames.push(f);
    rec.write(JSON.stringify(f) + '\n');
    for (const l of [...listeners]) l(msg);
  });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exited = new Promise((resolve) => child.on('exit', (code, sig) => resolve({ code, sig })));
  const api = {
    child, frames, t0,
    get stderr() { return stderr; },
    exited,
    send(msg) {
      const f = { dir: 'out', t: Date.now() - t0, msg };
      frames.push(f);
      rec.write(JSON.stringify(f) + '\n');
      child.stdin.write(JSON.stringify(msg) + '\n');
    },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** wait for first message matching pred (checks already-received too if fromIdx given) */
    waitFor(pred, timeoutMs = 120000, label = 'frame') {
      return new Promise((resolve, reject) => {
        const to = setTimeout(() => { off(); reject(new Error(`timeout waiting for ${label} (${name})`)); }, timeoutMs);
        const off = api.on((m) => { if (pred(m)) { clearTimeout(to); off(); resolve(m); } });
      });
    },
    note(text) { rec.write(JSON.stringify({ dir: 'note', t: Date.now() - t0, note: text }) + '\n'); },
    async close(graceMs = 3000) {
      try { child.stdin.end(); } catch {}
      const r = await Promise.race([exited, sleep(graceMs).then(() => null)]);
      if (!r) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} }
      const r2 = await Promise.race([exited, sleep(2000).then(() => null)]);
      if (!r2) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
      rec.end();
      return exited;
    },
  };
  return api;
}

/** Minimal JSON-RPC 2.0 client over an ndjsonProc (Codex app-server / ACP). */
export function jsonRpc(proc, { onRequest } = {}) {
  let nextId = 1;
  const pending = new Map();
  const notes = [];
  proc.on(async (m) => {
    if (m && m.id !== undefined && (m.result !== undefined || m.error !== undefined) && m.method === undefined) {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); m.error ? p.reject(Object.assign(new Error(m.error.message), { rpc: m.error })) : p.resolve(m.result); }
      return;
    }
    if (m && m.method && m.id !== undefined) {
      // server -> client request
      let result, error;
      try { result = onRequest ? await onRequest(m) : undefined; } catch (e) { error = { code: -32000, message: String(e.message || e) }; }
      if (result === undefined && !error) error = { code: -32601, message: `unhandled ${m.method}` };
      proc.send(error ? { jsonrpc: '2.0', id: m.id, error } : { jsonrpc: '2.0', id: m.id, result });
      return;
    }
    if (m && m.method) notes.push(m);
  });
  return {
    notes,
    request(method, params, timeoutMs = 120000) {
      const id = nextId++;
      proc.send({ jsonrpc: '2.0', id, method, params });
      return new Promise((resolve, reject) => {
        const to = setTimeout(() => { pending.delete(id); reject(new Error(`rpc timeout ${method}`)); }, timeoutMs);
        pending.set(id, {
          resolve: (v) => { clearTimeout(to); resolve(v); },
          reject: (e) => { clearTimeout(to); reject(e); },
        });
      });
    },
    notify(method, params) { proc.send({ jsonrpc: '2.0', method, params }); },
  };
}

/** List descendant pids of a process (macOS ps). */
export function descendants(pid) {
  const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const rows = out.trim().split('\n').map((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/); return m ? { pid: +m[1], ppid: +m[2], cmd: m[3] } : null; }).filter(Boolean);
  const res = []; const q = [pid];
  while (q.length) { const p = q.shift(); for (const r of rows) if (r.ppid === p) { res.push(r); q.push(r.pid); } }
  return res;
}
export function pgrep(pattern) {
  try { return execFileSync('pgrep', ['-fl', pattern], { encoding: 'utf8' }).trim(); } catch { return ''; }
}

// ---------------------------------------------------------------- scrubbing
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
export function scrubString(s) {
  return s
    .replaceAll(HOME, '~')
    .replace(new RegExp(`\\b${USERNAME}\\b`, 'g'), 'user')
    .replace(/\/(private\/)?tmp\/swarmide-spike-[\w-]+/g, '/tmp/swarmide-spike-XXXX')
    .replace(/\/var\/folders\/[^\s"']+/g, '/var/folders/XXXX')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b(sk|pk|rk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{12,}/g, '<secret>')
    .replace(/\bey[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '<jwt>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/g, '$1<redacted>')
    .replace(/\b(RateLimitResetCredit|acct|org|user)_[A-Za-z0-9]{12,}/g, '$1_<redacted>');
}
const SECRET_KEYS = /^(authorization|api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|password|cookie|account[_-]?(id|uuid)|organization[_-]?(id|uuid)|user[_-]?id|email)$/i;
export function scrub(v, uuidMap = new Map()) {
  if (typeof v === 'string') {
    let s = scrubString(v);
    s = s.replace(UUID, (u) => { if (!uuidMap.has(u)) uuidMap.set(u, `00000000-0000-4000-8000-${String(uuidMap.size + 1).padStart(12, '0')}`); return uuidMap.get(u); });
    return s;
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, uuidMap));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[scrubString(k)] = SECRET_KEYS.test(k) && x !== null && typeof x !== 'boolean' ? '<redacted>' : scrub(x, uuidMap);
    return o;
  }
  return v;
}
/** Copy out/<name>.jsonl -> fixtures/<backend>/<name>.jsonl scrubbed. Optionally cap stream deltas. */
export function promote(backend, name, { maxDeltas = 40, isDelta = () => false, transform = (m) => m } = {}) {
  const src = path.join(OUT, `${name}.jsonl`);
  const dstDir = path.join(FIXTURES, backend);
  fs.mkdirSync(dstDir, { recursive: true });
  const uuidMap = new Map();
  let deltas = 0, dropped = 0;
  const lines = [];
  for (const line of fs.readFileSync(src, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const f = JSON.parse(line);
    if (f.msg) f.msg = transform(f.msg);
    if (f.msg && isDelta(f.msg)) { if (++deltas > maxDeltas) { dropped++; continue; } }
    lines.push(JSON.stringify(scrub(f, uuidMap)));
  }
  if (dropped) lines.push(JSON.stringify({ dir: 'note', note: `fixture truncated: ${dropped} further delta frames dropped` }));
  fs.writeFileSync(path.join(dstDir, `${name}.jsonl`), lines.join('\n') + '\n');
}

export function writeResult(name, obj) {
  fs.writeFileSync(path.join(OUT, `${name}.result.json`), JSON.stringify(obj, null, 2));
  console.log(`\n=== ${name} ===\n` + JSON.stringify(obj, null, 2));
}
