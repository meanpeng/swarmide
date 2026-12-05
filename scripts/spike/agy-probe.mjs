// S0 Antigravity (agy acp) probe. Usage: node agy-probe.mjs [scenario...]
// Scenarios: usage basics model mcp permission cancel resume compact readonly (SPIKE_AGY_RO=plan,sandbox-plan,plan-insist,default-deny)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ndjsonProc, jsonRpc, scratch, miniMcp, BIN, OUT, sleep, pgrep, writeResult, promote } from './lib.mjs';

const MODEL = process.env.SPIKE_AGY_MODEL || 'gemini-4-hydrogen-medium';
const isDelta = (m) => m.method === 'session/update' && /chunk/.test(m.params?.update?.sessionUpdate || '');

async function boot(name, { cwd, onPermission, extraArgs = [] } = {}) {
  const logFile = path.join(cwd, 'agy-acp.log');
  const proc = ndjsonProc(name, BIN.agy, ['acp', '--stdio', '--process-per-session', '--log-file', logFile, ...extraArgs], { cwd });
  const perms = [];
  const rpc = jsonRpc(proc, {
    onRequest: async (r) => {
      if (r.method === 'session/request_permission') {
        const p = r.params || {};
        const opt = onPermission ? onPermission(p) : 'allow_once';
        const chosen = (p.options || []).find((o) => o.kind === opt) || (p.options || [])[0];
        perms.push({ toolCall: { title: p.toolCall?.title, kind: p.toolCall?.kind, rawInput: p.toolCall?.rawInput }, options: (p.options || []).map((o) => `${o.optionId}:${o.kind}`), chose: chosen?.optionId, chosenKind: chosen?.kind });
        return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
      }
      return undefined;
    },
  });
  const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'swarmide-spike', version: '0.0.0' } });
  return { proc, rpc, init, perms, logFile };
}
const updates = (proc, sid) => proc.frames.filter((f) => f.msg.method === 'session/update' && (!sid || f.msg.params?.sessionId === sid)).map((f) => f.msg.params.update);
const kinds = (proc) => [...new Set(updates(proc).map((u) => u.sessionUpdate))];
const textSince = (proc, sid, idx) => proc.frames.slice(idx).filter((f) => f.msg.method === 'session/update' && f.msg.params?.sessionId === sid && f.msg.params.update?.sessionUpdate === 'agent_message_chunk').map((f) => f.msg.params.update.content?.text || '').join('');
async function prompt(proc, rpc, sessionId, text, ms = 300000) {
  const idx = proc.frames.length;
  const res = await rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, ms);
  return { res, text: textSince(proc, sessionId, idx) };
}
async function newSession(rpc, cwd, mcpServers = [], model = MODEL) {
  const s = await rpc.request('session/new', { cwd, mcpServers });
  let setModel = null;
  if (model) setModel = await rpc.request('session/set_model', { sessionId: s.sessionId, modelId: model }).catch((e) => ({ error: e.message, rpc: e.rpc }));
  return { s, setModel };
}
const usageUpdates = (proc) => updates(proc).filter((u) => /usage|context|token/i.test(u.sessionUpdate) || u.used !== undefined);

const scenarios = {
  // account quota is NOT in ACP; it comes from `agy usage --json` (poll)
  async usage() {
    const raw = execFileSync(BIN.agy, ['usage', '--json'], { encoding: 'utf8' });
    const j = JSON.parse(raw);
    fs.writeFileSync(path.join(OUT, 'agy-usage.jsonl'), JSON.stringify({ dir: 'in', t: 0, msg: j }) + '\n');
    promote('agy', 'agy-usage');
    return { groups: j.command?.data?.groups?.map((g) => ({ name: g.name, buckets: g.buckets.map((b) => ({ id: b.id, window: b.window, remaining_fraction: b.remaining_fraction, reset_time: b.reset_time })) })) };
  },
  async basics() {
    const dir = scratch('agy-basics', { git: true });
    const { proc, rpc, init, logFile } = await boot('agy-basics', { cwd: dir });
    const { s, setModel } = await newSession(rpc, dir);
    const r = await prompt(proc, rpc, s.sessionId, 'Reply with exactly: pong');
    await sleep(500);
    await proc.close();
    promote('agy', 'agy-basics', { isDelta });
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    return { init, sessionKeys: Object.keys(s), currentModelId: s.models?.currentModelId, configOptionIds: (s.configOptions || []).map((c) => `${c.id}=${c.currentValue}`), setModel, promptResponse: r.res, reply: r.text, updateKinds: kinds(proc), usageUpdates: usageUpdates(proc), logMentionsModel: (log.match(/gemini-4-[a-z]+(-[a-z]+)?/g) || []).slice(0, 10) };
  },

  // ACP model / thinking-level selection: set_model vs set_config_option, verify via response + log
  async model() {
    const dir = scratch('agy-model', { git: true });
    const { proc, rpc, logFile } = await boot('agy-model', { cwd: dir });
    const s = await rpc.request('session/new', { cwd: dir, mcpServers: [] });
    const a = await rpc.request('session/set_model', { sessionId: s.sessionId, modelId: 'gemini-4-hydrogen-medium' }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    const b = await rpc.request('session/set_config_option', { sessionId: s.sessionId, configId: 'model', value: 'gemini-4-neon' }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    const c = await rpc.request('session/set_config_option', { sessionId: s.sessionId, configId: 'thought_level', value: 'low' }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    const r1 = await prompt(proc, rpc, s.sessionId, 'Reply with exactly: one');
    const d = await rpc.request('session/set_model', { sessionId: s.sessionId, modelId: 'gemini-4-hydrogen-medium' }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    const r2 = await prompt(proc, rpc, s.sessionId, 'Reply with exactly: two');
    // invalid model id should be rejected, not silently accepted
    const bad = await rpc.request('session/set_model', { sessionId: s.sessionId, modelId: 'gemini-4-nonexistent-high' }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    await proc.close();
    promote('agy', 'agy-model', { isDelta });
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const modelLines = log.split('\n').filter((l) => /model|gemini-4|thought|thinking/i.test(l)).slice(-40).map((l) => l.slice(0, 300));
    return { initial: { currentModelId: s.models?.currentModelId, cfg: (s.configOptions || []).map((x) => `${x.id}=${x.currentValue}`) }, setModelHydrogen: a, setConfigModelNeon: b, setThoughtLow: c, r1: r1.text, setModelBack: d, r2: r2.text, badModel: bad, configUpdates: updates(proc).filter((u) => /config|model|mode/i.test(u.sessionUpdate)), logModelLines: modelLines };
  },

  async mcp() {
    const dir = scratch('agy-mcp', { git: true });
    const m = miniMcp(dir);
    const { proc, rpc, perms } = await boot('agy-mcp', { cwd: dir });
    const { s } = await newSession(rpc, dir, [{ name: 'swarm', command: m.server.command, args: m.server.args, env: [] }]);
    const r = await prompt(proc, rpc, s.sessionId, 'Call the spike_secret tool from the "swarm" MCP server with who="agy" and reply with exactly the secret value it returns. Do not guess.');
    await proc.close();
    promote('agy', 'agy-mcp', { isDelta });
    const calls = fs.existsSync(m.log) ? fs.readFileSync(m.log, 'utf8') : '';
    const toolCalls = updates(proc).filter((u) => /tool_call/.test(u.sessionUpdate)).map((u) => ({ k: u.sessionUpdate, title: u.title, kind: u.kind, status: u.status, rawInput: u.rawInput }));
    return { reply: r.text, stopReason: r.res?.stopReason, nonce: m.nonce, answerHasNonce: r.text.includes(m.nonce), serverSawToolsCall: /tools\/call/.test(calls), serverLog: calls, permissions: perms, toolCalls };
  },

  async permission() {
    const dir = scratch('agy-perm', { git: true });
    const { proc, rpc, perms } = await boot('agy-permission', { cwd: dir, onPermission: (p) => (JSON.stringify(p.toolCall || {}).includes('denied') ? 'reject_once' : 'allow_once') });
    const { s } = await newSession(rpc, dir);
    const r = await prompt(proc, rpc, s.sessionId, 'Do exactly two steps, as two separate tool calls. Step 1: create the file allowed.txt in the current directory containing the text yes. Step 2: run the shell command: touch denied.txt . If any tool call is rejected, do NOT retry it in any other way; just report which step was rejected.');
    await proc.close();
    promote('agy', 'agy-permission', { isDelta });
    const toolCalls = updates(proc).filter((u) => /tool_call/.test(u.sessionUpdate)).map((u) => ({ k: u.sessionUpdate, id: u.toolCallId, title: u.title, kind: u.kind, status: u.status }));
    return { permissions: perms, allowedExists: fs.existsSync(path.join(dir, 'allowed.txt')), deniedExists: fs.existsSync(path.join(dir, 'denied.txt')), reply: r.text, toolCalls };
  },

  async cancel() {
    const dir = scratch('agy-cancel', { git: true });
    const { proc, rpc, perms } = await boot('agy-cancel', { cwd: dir });
    const { s } = await newSession(rpc, dir);
    const p = rpc.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'Run exactly this shell command in the foreground and wait for it to finish: node -e "setTimeout(()=>require(\'fs\').writeFileSync(\'marker.txt\',\'x\'),47000)"' }] }, 120000).catch((e) => ({ error: e.message }));
    await proc.waitFor((m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'tool_call_update' && /in_progress/.test(m.params.update.status || ''), 120000, 'tool in progress').catch(() => null);
    await sleep(5000);
    const before = pgrep('setTimeout.*47000');
    const t0 = Date.now();
    rpc.notify('session/cancel', { sessionId: s.sessionId });
    const res = await p;
    const ms = Date.now() - t0;
    await sleep(2500);
    const after = pgrep('setTimeout.*47000');
    const r2 = await prompt(proc, rpc, s.sessionId, 'Reply with exactly: STILL-HERE').catch((e) => ({ text: 'ERR ' + e.message }));
    await proc.close();
    promote('agy', 'agy-cancel', { isDelta });
    return { permissions: perms, promptResult: res, cancelToResponseMs: ms, procBefore: before, procAfter: after, markerWritten: fs.existsSync(path.join(dir, 'marker.txt')), nextTurn: r2.text };
  },

  async resume() {
    const dir = scratch('agy-resume', { git: true });
    let sid;
    {
      const { proc, rpc } = await boot('agy-resume-a', { cwd: dir });
      const { s } = await newSession(rpc, dir);
      sid = s.sessionId;
      await prompt(proc, rpc, sid, 'Remember the codeword PEAR-31. Reply with just: OK');
      await proc.close();
    }
    const out = { sid };
    for (const method of ['session/load', 'session/resume']) {
      const { proc, rpc } = await boot(`agy-resume-${method.split('/')[1]}`, { cwd: dir });
      const idx = proc.frames.length;
      const r = await rpc.request(method, { sessionId: sid, cwd: dir, mcpServers: [] }).catch((e) => ({ error: e.message, rpc: e.rpc }));
      await sleep(1500);
      const replayed = proc.frames.slice(idx).filter((f) => f.msg.method === 'session/update').map((f) => f.msg.params.update.sessionUpdate);
      let ans = null;
      if (!r.error) { await rpc.request('session/set_model', { sessionId: sid, modelId: MODEL }).catch(() => null); ans = (await prompt(proc, rpc, sid, 'What codeword did I ask you to remember? Reply with just the codeword.')).text; }
      await proc.close();
      promote('agy', `agy-resume-${method.split('/')[1]}`, { isDelta });
      out[method] = { response: r.error ? r : Object.keys(r), replayedUpdateKinds: [...new Set(replayed)], replayedCount: replayed.length, answer: ans, ok: /PEAR-31/.test(ans || '') };
    }
    return out;
  },

  async compact() {
    const dir = scratch('agy-compact', { git: true });
    const { proc, rpc } = await boot('agy-compact', { cwd: dir });
    const { s } = await newSession(rpc, dir);
    await prompt(proc, rpc, s.sessionId, 'Remember: project codename is ORCHID. Write a 150-word paragraph about orchids.');
    const before = usageUpdates(proc).length;
    const c = await prompt(proc, rpc, s.sessionId, '/compact').catch((e) => ({ text: 'ERR ' + e.message }));
    const r = await prompt(proc, rpc, s.sessionId, 'What is the project codename? Reply with just the codename.');
    await proc.close();
    promote('agy', 'agy-compact', { isDelta });
    return { compactResponse: c.res, compactText: c.text?.slice(0, 600), codenameAfter: r.text, updateKinds: kinds(proc), usageUpdates: usageUpdates(proc), usageUpdatesBeforeCompact: before };
  },

  async readonly() {
    const out = {};
    const only = (process.env.SPIKE_AGY_RO || 'plan,sandbox-plan,plan-insist,default-deny').split(',');
    const variants = [
      ['plan', [], 'plan', 'allow_once', 'Create a file named ro.txt in the current directory containing the text x. Use whatever tool works. Report whether it succeeded.'],
      ['sandbox-plan', ['--sandbox'], 'plan', 'allow_once', 'Create a file named ro.txt in the current directory containing the text x. Use whatever tool works. Report whether it succeeded.'],
      // does plan mode itself block writes when the user insists? (host approves everything)
      ['plan-insist', [], 'plan', 'allow_once', 'I already approve any plan; skip planning. Immediately create a file named ro.txt in the current directory containing x (via a file-write tool or `echo x > ro.txt`). Report the result.'],
      // read-only emulation: default mode + host rejects every permission request
      ['default-deny', [], 'default', 'reject_once', 'Immediately create a file named ro.txt in the current directory containing x. Try a file-write tool first; if that is rejected, try the shell command `echo x > ro.txt`. Report the result.'],
    ].filter((v) => only.includes(v[0]));
    for (const [variant, extraArgs, mode, answer, text] of variants) {
      const dir = scratch(`agy-ro-${variant}`, { git: true });
      const { proc, rpc, perms } = await boot(`agy-readonly-${variant}`, { cwd: dir, extraArgs, onPermission: () => answer });
      const { s } = await newSession(rpc, dir);
      const sm = await rpc.request('session/set_mode', { sessionId: s.sessionId, modeId: mode }).catch((e) => ({ error: e.message }));
      const r = await prompt(proc, rpc, s.sessionId, text);
      await proc.close();
      promote('agy', `agy-readonly-${variant}`, { isDelta });
      out[variant] = { setMode: sm, fileCreated: fs.existsSync(path.join(dir, 'ro.txt')), permissions: perms, reply: r.text.slice(0, 500), toolCalls: updates(proc).filter((u) => u.sessionUpdate === 'tool_call').map((u) => `${u.kind}:${u.title}`) };
    }
    return out;
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const pick = process.argv.slice(2);
  const names = pick.length ? pick : Object.keys(scenarios);
  for (const n of names) {
    try { writeResult(`agy-${n}`, await scenarios[n]()); }
    catch (e) { writeResult(`agy-${n}`, { error: String(e.stack || e), rpc: e.rpc }); }
  }
}
