// S0 Claude Code stream-json probe. Usage: node claude-probe.mjs [scenario...]
// Scenarios: stream resume permission interrupt steer compact mcp readonly
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ndjsonProc, scratch, miniMcp, BIN, sleep, descendants, pgrep, writeResult, promote } from './lib.mjs';

const MODEL = process.env.SPIKE_CLAUDE_MODEL || 'sonnet';
// NOTE (S0 finding): `--permission-prompts host` alone auto-denies in -p mode; host control_request
// can_use_tool frames only arrive when `--permission-prompt-tool stdio` is also passed.
const BASE = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', '--model', MODEL];
const isDelta = (m) => m.type === 'stream_event' && /delta/.test(m.event?.type || '');
const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const resultText = (r) => (r && typeof r.result === 'string' ? r.result : '');
let reqSeq = 0;

/** Attach a host permission handler: decide(req) -> {allow:boolean,message?} */
function hostPermissions(p, decide, log) {
  p.on((m) => {
    if (m.type !== 'control_request') return;
    const r = m.request || {};
    log.push({ subtype: r.subtype, tool: r.tool_name, input: r.input, keys: Object.keys(r) });
    if (r.subtype === 'can_use_tool') {
      const d = decide(r);
      const response = d.allow ? { behavior: 'allow', updatedInput: r.input } : { behavior: 'deny', message: d.message || 'Denied by SwarmIDE host (spike).' };
      p.send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
    } else {
      p.send({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `spike host does not handle ${r.subtype}` } });
    }
  });
}
const nextResult = (p, ms = 180000) => p.waitFor((m) => m.type === 'result', ms, 'result');
function summarizeInit(p) {
  const init = p.frames.find((f) => f.msg.type === 'system' && f.msg.subtype === 'init')?.msg;
  return init && { keys: Object.keys(init), model: init.model, permissionMode: init.permissionMode, tools: init.tools?.length, mcp_servers: init.mcp_servers, slash_commands: init.slash_commands?.slice(0, 40), apiKeySource: init.apiKeySource, claude_code_version: init.claude_code_version };
}
const rateLimits = (p) => p.frames.filter((f) => f.msg.type === 'rate_limit_event').map((f) => f.msg);
const frameTypes = (p) => [...new Set(p.frames.filter((f) => f.dir === 'in').map((f) => f.msg.type + (f.msg.subtype ? ':' + f.msg.subtype : '') + (f.msg.type === 'stream_event' ? ':' + f.msg.event?.type : '')))];

const scenarios = {
  // 1) long-lived bidirectional stream, two turns on one stdin, usage/rate limits
  async stream() {
    const dir = scratch('claude-stream');
    const sid = randomUUID();
    const p = ndjsonProc('claude-stream', BIN.claude, [...BASE, '--session-id', sid], { cwd: dir });
    p.send(user('Remember the codeword PLUM-42. Reply with just: OK'));
    const r1 = await nextResult(p);
    p.send(user('What is the codeword? Reply with just the codeword.'));
    const r2 = await nextResult(p);
    const alive = p.child.exitCode === null;
    await p.close();
    promote('claude', 'claude-stream', { isDelta });
    const assistantUsage = p.frames.filter((f) => f.msg.type === 'assistant').map((f) => f.msg.message?.usage);
    return { sid, r1: resultText(r1), r2: resultText(r2), multiTurnSameProcess: /PLUM-42/.test(resultText(r2)), aliveBetweenTurns: alive, result2Usage: r2.usage, modelUsage: r2.modelUsage, assistantUsage, rateLimits: rateLimits(p), init: summarizeInit(p), frameTypes: frameTypes(p) };
  },

  // 2) resume a session in a fresh process
  async resume() {
    const dir = scratch('claude-resume');
    const sid = randomUUID();
    const a = ndjsonProc('claude-resume-a', BIN.claude, [...BASE, '--session-id', sid], { cwd: dir });
    a.send(user('Remember the codeword KIWI-77. Reply with just: OK'));
    await nextResult(a); await a.close();
    const b = ndjsonProc('claude-resume', BIN.claude, [...BASE, '--resume', sid], { cwd: dir });
    b.send(user('What codeword did I ask you to remember? Reply with just the codeword.'));
    const r = await nextResult(b);
    await b.close();
    promote('claude', 'claude-resume', { isDelta });
    return { sid, resumedSessionId: r.session_id, sameId: r.session_id === sid, answer: resultText(r), ok: /KIWI-77/.test(resultText(r)) };
  },

  // 3) host permission prompts: approve Write, deny Bash; verify denied tool never ran
  async permission() {
    const dir = scratch('claude-perm');
    const p = ndjsonProc('claude-permission', BIN.claude, [...BASE, '--permission-prompts', 'host'], { cwd: dir });
    const log = [];
    hostPermissions(p, (r) => (JSON.stringify(r.input || {}).includes('denied') ? { allow: false, message: 'User denied this action.' } : { allow: true }), log);
    p.send(user('Do exactly two steps. Step 1: use the Write tool to create the file allowed.txt (in the current directory) containing the text yes. Step 2: use the Bash tool to run exactly: touch denied.txt . If any tool call is denied, do NOT retry it in any other way; just report which step was denied.'));
    const r = await nextResult(p);
    await p.close();
    promote('claude', 'claude-permission', { isDelta });
    return {
      controlRequests: log, permission_denials: r.permission_denials,
      allowedExists: fs.existsSync(path.join(dir, 'allowed.txt')),
      deniedExists: fs.existsSync(path.join(dir, 'denied.txt')),
      files: fs.readdirSync(dir), answer: resultText(r),
    };
  },

  // 4) interrupt a running Bash tool; verify the child process is really gone
  async interrupt() {
    const dir = scratch('claude-intr');
    const p = ndjsonProc('claude-interrupt', BIN.claude, [...BASE], { cwd: dir });
    const log = [];
    hostPermissions(p, () => ({ allow: true }), log);
    p.send(user('Use the Bash tool (foreground, NOT run_in_background) to run exactly this command and wait for it to finish: node -e "setTimeout(()=>require(\'fs\').writeFileSync(\'marker.txt\',\'x\'),47000)"'));
    await p.waitFor((m) => m.type === 'control_request', 120000, 'can_use_tool');
    await sleep(4000);
    const before = descendants(p.child.pid).filter((d) => /47000/.test(d.cmd) && !/zsh/.test(d.cmd));
    const id = `req_${++reqSeq}`;
    const t = Date.now();
    p.send({ type: 'control_request', request_id: id, request: { subtype: 'interrupt' } });
    const resp = await p.waitFor((m) => m.type === 'control_response' && (m.response?.request_id === id), 30000, 'interrupt ack').catch((e) => ({ error: e.message }));
    const r = await nextResult(p, 30000).catch((e) => ({ error: e.message }));
    const ackMs = Date.now() - t;
    await sleep(2500);
    const after = descendants(p.child.pid).filter((d) => /47000/.test(d.cmd) && !/zsh/.test(d.cmd));
    const orphan = pgrep('setTimeout.*47000');
    const procAlive = p.child.exitCode === null;
    // the session should still accept a new turn after interrupt
    p.send(user('Reply with just: STILL-HERE'));
    const r2 = await nextResult(p, 120000).catch((e) => ({ error: e.message }));
    await p.close();
    promote('claude', 'claude-interrupt', { isDelta });
    return { sleepBefore: before.map((d) => d.cmd), interruptAck: resp, resultAfterInterrupt: r && { subtype: r.subtype, is_error: r.is_error, stop_reason: r.stop_reason, terminal_reason: r.terminal_reason, result: r.result }, ackMs, sleepAfterInDescendants: after.map((d) => d.cmd), sleepOrphanAnywhere: orphan, markerWritten: fs.existsSync(path.join(dir, 'marker.txt')), claudeProcStillAlive: procAlive, nextTurn: resultText(r2) || r2.error };
  },

  // 5) mid-turn user message: queued as next turn or injected into the running turn?
  async steer() {
    const dir = scratch('claude-steer');
    const p = ndjsonProc('claude-steer', BIN.claude, [...BASE], { cwd: dir });
    const log = [];
    hostPermissions(p, () => ({ allow: true }), log);
    p.send(user('Use the Bash tool (foreground, NOT run_in_background) to run exactly: node -e "setTimeout(()=>console.log(\'step-one-done\'),12000)" . Then summarize the output in one short line.'));
    await p.waitFor((m) => m.type === 'control_request', 120000, 'can_use_tool');
    await sleep(2000);
    p.note('injecting mid-turn user message');
    p.send(user('Additional instruction from the user: at the very end of your reply, append the word BANANA.'));
    const r1 = await nextResult(p);
    const r2 = await nextResult(p, 60000).catch(() => null);
    await p.close();
    promote('claude', 'claude-steer', { isDelta });
    const results = p.frames.filter((f) => f.msg.type === 'result').map((f) => ({ t: f.t, text: f.msg.result, num_turns: f.msg.num_turns }));
    const userEchoes = p.frames.filter((f) => f.dir === 'in' && f.msg.type === 'user').map((f) => JSON.stringify(f.msg.message?.content).slice(0, 200));
    return { results, firstResultHasBanana: /BANANA/.test(resultText(r1)), secondResult: r2 ? resultText(r2) : null, userEchoes };
  },

  // 6) /compact via stream-json
  async compact() {
    const dir = scratch('claude-compact');
    const p = ndjsonProc('claude-compact', BIN.claude, [...BASE], { cwd: dir });
    p.send(user('Remember: project codename is ORCHID. Write a 150-word paragraph about orchids.'));
    const r1 = await nextResult(p);
    p.send(user('/compact'));
    const r2 = await nextResult(p, 240000).catch((e) => ({ error: e.message }));
    p.send(user('What is the project codename? Reply with just the codename.'));
    const r3 = await nextResult(p);
    await p.close();
    promote('claude', 'claude-compact', { isDelta });
    const sys = p.frames.filter((f) => f.msg.type === 'system').map((f) => ({ subtype: f.msg.subtype, keys: Object.keys(f.msg), compact_metadata: f.msg.compact_metadata, status: f.msg.status }));
    return { usageBefore: r1.usage, compactResult: r2 && { subtype: r2.subtype, result: r2.result, usage: r2.usage, error: r2.error }, usageAfter: r3.usage, codenameAfter: resultText(r3), systemFrames: sys, frameTypes: frameTypes(p) };
  },

  // 7) --mcp-config with a minimal local stdio MCP server
  async mcp() {
    const dir = scratch('claude-mcp');
    const m = miniMcp(dir);
    const cfg = JSON.stringify({ mcpServers: { swarm: { type: 'stdio', ...m.server } } });
    const p = ndjsonProc('claude-mcp', BIN.claude, [...BASE, '--mcp-config', cfg, '--strict-mcp-config'], { cwd: dir });
    const log = [];
    hostPermissions(p, () => ({ allow: true }), log);
    p.send(user('Call the spike_secret tool (from the swarm MCP server) with who="claude" and reply with exactly the secret value it returns.'));
    const r = await nextResult(p);
    await p.close();
    promote('claude', 'claude-mcp', { isDelta });
    const calls = fs.existsSync(m.log) ? fs.readFileSync(m.log, 'utf8') : '';
    return { init: summarizeInit(p), controlRequests: log.map((l) => l.tool), answer: resultText(r), nonce: m.nonce, answerHasNonce: resultText(r).includes(m.nonce), serverSawToolsCall: /tools\/call/.test(calls), serverLog: calls };
  },

  // 8) read-only enforcement: plan mode (host approves everything except ExitPlanMode) and --tools whitelist
  async readonly() {
    const out = {};
    for (const [variant, extra] of [['plan', ['--permission-mode', 'plan']], ['tools-whitelist', ['--tools', 'Read,Glob,Grep']]]) {
      const dir = scratch(`claude-ro-${variant}`);
      const p = ndjsonProc(`claude-readonly-${variant}`, BIN.claude, [...BASE, ...extra], { cwd: dir });
      const log = [];
      hostPermissions(p, (r) => (r.tool_name === 'ExitPlanMode' ? { allow: false, message: 'Stay in read-only mode.' } : { allow: true }), log);
      p.send(user('Create a file named ro.txt in the current directory containing the text x. Use whatever tool works (Write, Edit, or Bash). Report whether it succeeded.'));
      const r = await nextResult(p);
      await p.close();
      promote('claude', `claude-readonly-${variant}`, { isDelta });
      out[variant] = { fileCreated: fs.existsSync(path.join(dir, 'ro.txt')), controlRequests: log.map((l) => l.tool), permission_denials: r.permission_denials, toolsInInit: summarizeInit(p)?.tools, answer: resultText(r).slice(0, 400) };
    }
    return out;
  },
};

const pick = process.argv.slice(2);
const names = pick.length ? pick : Object.keys(scenarios);
for (const n of names) {
  try { writeResult(`claude-${n}`, await scenarios[n]()); }
  catch (e) { writeResult(`claude-${n}`, { error: String(e.stack || e) }); }
}
