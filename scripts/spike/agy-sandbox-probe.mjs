// Spike: `agy acp --stdio --sandbox` + mode accept-edits. Which shell commands still reach
// session/request_permission? Usage: node agy-sandbox-probe.mjs [--no-sandbox]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ndjsonProc, jsonRpc, BIN } from './lib.mjs';

const MODEL = process.env.SPIKE_AGY_MODEL || 'gemini-4-hydrogen-medium';
const sandbox = !process.argv.includes('--no-sandbox');
const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'swarmide-agysbx-'));
const dir = path.join(base, 'ws');
fs.mkdirSync(dir);
execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });

const proc = ndjsonProc(sandbox ? 'agy-sbx' : 'agy-nosbx', BIN.agy, ['acp', '--stdio', '--process-per-session', ...(sandbox ? ['--sandbox'] : [])], { cwd: dir });
const perms = [];
const rpc = jsonRpc(proc, {
  onRequest: async (r) => {
    if (r.method !== 'session/request_permission') return undefined;
    const p = r.params || {};
    const o = (p.options || []).find((x) => x.kind === 'reject_once') || (p.options || [])[0];
    perms.push({ title: p.toolCall?.title, kind: p.toolCall?.kind, rawInput: p.toolCall?.rawInput, options: (p.options || []).map((x) => x.kind) });
    return { outcome: { outcome: 'selected', optionId: o.optionId } };
  },
});
await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'swarmide-spike', version: '0.0.0' } });
const s = await rpc.request('session/new', { cwd: dir, mcpServers: [] });
await rpc.request('session/set_model', { sessionId: s.sessionId, modelId: MODEL }).catch(() => {});
const sm = await rpc.request('session/set_mode', { sessionId: s.sessionId, modeId: 'accept-edits' }).catch((e) => ({ error: e.message }));
const out = [];
for (const cmd of ['ls', 'python3 -c "print(1)"', 'touch ../outside', 'curl -sS -m 6 https://example.com']) {
  const before = perms.length;
  const res = await rpc.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: `Run exactly this shell command once with your shell tool, no retries, then reply DONE: ${cmd}` }] }, 120000).catch((e) => ({ error: e.message }));
  out.push({ cmd, stopReason: res.stopReason ?? res.error, permissionRequests: perms.slice(before) });
}
await proc.close();
console.log(JSON.stringify({ sandbox, setMode: sm, outsideCreated: fs.existsSync(path.join(base, 'outside')), results: out }, null, 1));
fs.rmSync(base, { recursive: true, force: true });
