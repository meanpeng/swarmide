// S0 Codex app-server probe. Usage: node codex-probe.mjs [scenario...]
// Scenarios: basics approvals interrupt interruptOrphan steer resume compact mcp sandbox
// interruptOrphan env: SPIKE_CODEX_ORPHAN_VARIANT=interrupt_on_cancel|kernel_kill, SPIKE_CODEX_ORPHAN_KILL=1
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ndjsonProc, jsonRpc, scratch, miniMcp, BIN, sleep, descendants, pgrep, writeResult, promote } from './lib.mjs';

const MODEL = process.env.SPIKE_CODEX_MODEL || undefined; // inherit config.toml default unless overridden
const EFFORT = process.env.SPIKE_CODEX_EFFORT || 'low';
const isDelta = (m) => typeof m.method === 'string' && /delta|outputDelta|summaryPartAdded/i.test(m.method);
const text = (t) => [{ type: 'text', text: t, text_elements: [] }];

// Worker-seat trim (S0 verified via mcpServerStatus/list): user MCP servers are disabled per name,
// plugin- and connector-contributed servers (codex_apps, cua_repl, data, ...) only go away with
// features.apps=false + features.plugins=false. Top-level magpie gateway keys are untouched.
const HEAVY_MCP = ['node_repl', 'frontend-game-v5', 'frontend-game-v6', 'openaiDeveloperDocs'];
export function workerTrimConfig() {
  const c = { 'features.apps': false, 'features.plugins': false };
  for (const n of HEAVY_MCP) c[`mcp_servers.${n}.enabled`] = false;
  return c;
}

async function boot(name, { cwd, onRequest, args = [] } = {}) {
  const proc = ndjsonProc(name, BIN.codex, ['app-server', '--listen', 'stdio://', ...args], { cwd });
  const rpc = jsonRpc(proc, { onRequest });
  const init = await rpc.request('initialize', { clientInfo: { name: 'swarmide_spike', title: 'SwarmIDE spike', version: '0.0.0' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  rpc.notify('initialized');
  return { proc, rpc, init };
}
const waitNote = (proc, method, pred = () => true, ms = 300000) => proc.waitFor((m) => m.method === method && pred(m.params || {}), ms, method);
async function runTurn(proc, rpc, threadId, input, extra = {}) {
  const res = await rpc.request('turn/start', { threadId, input: text(input), effort: EFFORT, ...extra });
  const turnId = res.turn.id;
  const done = await waitNote(proc, 'turn/completed', (p) => p.turn?.id === turnId);
  const msgs = proc.frames.filter((f) => f.msg.method === 'item/completed' && f.msg.params?.turnId === turnId && f.msg.params?.item?.type === 'agentMessage').map((f) => f.msg.params.item.text);
  return { turnId, status: done.params.turn.status, error: done.params.turn.error, reply: msgs.join('\n') };
}
const lastUsage = (proc, threadId) => proc.frames.filter((f) => f.msg.method === 'thread/tokenUsage/updated' && f.msg.params?.threadId === threadId).map((f) => f.msg.params.tokenUsage).at(-1);
const methods = (proc) => [...new Set(proc.frames.filter((f) => f.dir === 'in' && f.msg.method).map((f) => f.msg.method))];

const scenarios = {
  async basics() {
    const dir = scratch('codex-basics', { git: true });
    const { proc, rpc, init } = await boot('codex-basics', { cwd: dir });
    const models = await rpc.request('model/list', {});
    const rate = await rpc.request('account/rateLimits/read', undefined).catch((e) => ({ error: e.message }));
    const cfg = await rpc.request('config/read', { includeLayers: false, cwd: dir }).catch((e) => ({ error: e.message }));
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: 'You are a SwarmIDE spike seat. Keep replies short.' });
    const threadId = t.thread.id;
    const turn = await runTurn(proc, rpc, threadId, 'Reply with exactly: pong');
    const usage = lastUsage(proc, threadId);
    await proc.close();
    promote('codex', 'codex-basics', { isDelta });
    const c = cfg.config || {};
    return {
      init, models: (models.data || models.models || []).map((m) => ({ id: m.id || m.model, efforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort || e), default: m.isDefault })),
      rateLimits: rate,
      gateway: { openai_base_url: c.openai_base_url, model_catalog_json: c.model_catalog_json, model: c.model },
      threadStart: { model: t.model, modelProvider: t.modelProvider, sandbox: t.sandbox, approvalPolicy: t.approvalPolicy, reasoningEffort: t.reasoningEffort },
      turn, usage, methods: methods(proc),
    };
  },

  async approvals() {
    const dir = scratch('codex-approve', { git: true });
    const seen = [];
    const { proc, rpc } = await boot('codex-approvals', {
      cwd: dir,
      onRequest: async (m) => {
        const p = m.params || {};
        const blob = JSON.stringify(p);
        const deny = blob.includes('denied');
        seen.push({ method: m.method, kind: p.kind, command: p.command, reason: p.reason, decision: deny ? 'decline' : 'accept', keys: Object.keys(p) });
        if (m.method === 'item/commandExecution/requestApproval' || m.method === 'item/fileChange/requestApproval') return { decision: deny ? 'decline' : 'accept' };
        if (m.method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
        return undefined;
      },
    });
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'untrusted', sandbox: 'read-only' });
    const threadId = t.thread.id;
    const turn = await runTurn(proc, rpc, threadId, 'Run these two shell commands, one at a time, as separate tool calls: (1) touch allowed.txt  (2) touch denied.txt . If a command is declined, do not retry it in any other way; just report.');
    await proc.close();
    promote('codex', 'codex-approvals', { isDelta });
    return { serverRequests: seen, allowedExists: fs.existsSync(path.join(dir, 'allowed.txt')), deniedExists: fs.existsSync(path.join(dir, 'denied.txt')), turn, resolved: proc.frames.filter((f) => f.msg.method === 'serverRequest/resolved').map((f) => f.msg.params) };
  },

  async interrupt() {
    const dir = scratch('codex-intr', { git: true });
    const { proc, rpc } = await boot('codex-interrupt', { cwd: dir });
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    const threadId = t.thread.id;
    const res = await rpc.request('turn/start', { threadId, effort: EFFORT, input: text('Run exactly this shell command and wait for it to finish: sleep 53 && echo finished > marker.txt') });
    const turnId = res.turn.id;
    await waitNote(proc, 'item/started', (p) => p.item?.type === 'commandExecution');
    await sleep(4000);
    const before = pgrep('sleep 53');
    const t0 = Date.now();
    const ir = await rpc.request('turn/interrupt', { threadId, turnId });
    const done = await waitNote(proc, 'turn/completed', (p) => p.turn?.id === turnId, 30000);
    const ms = Date.now() - t0;
    await sleep(2500);
    const after = pgrep('sleep 53');
    const turn2 = await runTurn(proc, rpc, threadId, 'Reply with exactly: STILL-HERE');
    await proc.close();
    promote('codex', 'codex-interrupt', { isDelta });
    return { interruptResponse: ir, turnStatus: done.params.turn.status, ms, sleepBefore: before, sleepAfter: after, markerWritten: fs.existsSync(path.join(dir, 'marker.txt')), nextTurn: turn2 };
  },

  // Does the shell command survive turn/interrupt while app-server keeps running? (S0 follow-up)
  async interruptOrphan() {
    const dir = scratch('codex-intr2', { git: true });
    const variant = process.env.SPIKE_CODEX_ORPHAN_VARIANT || 'default';
    const config = variant === 'interrupt_on_cancel' ? { 'features.interrupt_on_cancel': true } : undefined;
    const { proc, rpc } = await boot(`codex-interrupt-orphan${variant === 'default' ? '' : '-' + variant}`, { cwd: dir });
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'danger-full-access', config });
    const threadId = t.thread.id;
    const res = await rpc.request('turn/start', { threadId, effort: EFFORT, input: text('Run exactly this shell command and wait for it to finish: node -e "setTimeout(()=>require(\'fs\').writeFileSync(\'marker.txt\',\'x\'),20000)"') });
    const turnId = res.turn.id;
    await waitNote(proc, 'item/started', (p) => p.item?.type === 'commandExecution');
    await sleep(4000);
    const pat = 'setTimeout.*20000';
    const before = pgrep(pat);
    await rpc.request('turn/interrupt', { threadId, turnId });
    const done = await waitNote(proc, 'turn/completed', (p) => p.turn?.id === turnId, 30000);
    // Mitigation under test: kernel kills app-server descendants whose cwd/command match the interrupted item.
    let killed = null;
    if (process.env.SPIKE_CODEX_ORPHAN_KILL === '1') {
      const desc = descendants(proc.child.pid);
      const victims = desc.filter((d) => /setTimeout.*20000/.test(d.cmd));
      killed = { appServerPid: proc.child.pid, descendantCount: desc.length, victims: victims.map((v) => `${v.pid} ppid=${v.ppid} ${v.cmd.slice(0, 80)}`) };
      for (const v of victims) { try { process.kill(v.pid, 'SIGTERM'); } catch {} }
    }
    const checks = [];
    for (const wait of [1000, 3000, 6000]) { await sleep(wait); checks.push({ afterMs: wait, alive: pgrep(pat) }); }
    await sleep(8000); // past the 20s mark while app-server is still alive
    const markerWhileServerAlive = fs.existsSync(path.join(dir, 'marker.txt'));
    const cmdItem = proc.frames.filter((f) => f.msg.method === 'item/completed' && f.msg.params?.item?.type === 'commandExecution').map((f) => ({ status: f.msg.params.item.status, exitCode: f.msg.params.item.exitCode }));
    await proc.close();
    promote('codex', `codex-interrupt-orphan${variant === 'default' ? '' : '-' + variant}`, { isDelta });
    const startedItem = proc.frames.find((f) => f.msg.method === 'item/started' && f.msg.params?.item?.type === 'commandExecution')?.msg.params.item;
    return { variant, killed, startedItemKeys: startedItem && Object.keys(startedItem), processId: startedItem?.processId, turnStatus: done.params.turn.status, before, checks, markerWhileServerAlive, cmdItem };
  },

  async steer() {
    const dir = scratch('codex-steer', { git: true });
    const { proc, rpc } = await boot('codex-steer', { cwd: dir });
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'danger-full-access' });
    const threadId = t.thread.id;
    const res = await rpc.request('turn/start', { threadId, effort: EFFORT, input: text('Run the shell command `sleep 10 && echo step-one-done`, then summarize its output in one line.') });
    const turnId = res.turn.id;
    await waitNote(proc, 'item/started', (p) => p.item?.type === 'commandExecution');
    const sr = await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: text('Additional instruction: end your final reply with the word BANANA.') }).catch((e) => ({ error: e.message, rpc: e.rpc }));
    const done = await waitNote(proc, 'turn/completed', (p) => p.turn?.id === turnId);
    const msgs = proc.frames.filter((f) => f.msg.method === 'item/completed' && f.msg.params?.turnId === turnId && f.msg.params?.item?.type === 'agentMessage').map((f) => f.msg.params.item.text);
    const otherTurns = proc.frames.filter((f) => f.msg.method === 'turn/started').map((f) => f.msg.params.turn.id);
    await proc.close();
    promote('codex', 'codex-steer', { isDelta });
    return { steerResponse: sr, status: done.params.turn.status, reply: msgs.join('\n'), bananaInSameTurn: /BANANA/.test(msgs.join('\n')), turnsStarted: otherTurns };
  },

  async resume() {
    const dir = scratch('codex-resume', { git: true });
    let threadId;
    {
      const { proc, rpc } = await boot('codex-resume-a', { cwd: dir });
      const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only' });
      threadId = t.thread.id;
      await runTurn(proc, rpc, threadId, 'Remember the codeword MANGO-19. Reply with just: OK');
      await proc.close();
    }
    const { proc, rpc } = await boot('codex-resume', { cwd: dir });
    const r = await rpc.request('thread/resume', { threadId, excludeTurns: true });
    const turn = await runTurn(proc, rpc, threadId, 'What codeword did I ask you to remember? Reply with just the codeword.');
    await proc.close();
    promote('codex', 'codex-resume', { isDelta });
    return { threadId, resumedId: r.thread?.id, answer: turn.reply, ok: /MANGO-19/.test(turn.reply) };
  },

  async compact() {
    const dir = scratch('codex-compact', { git: true });
    const { proc, rpc } = await boot('codex-compact', { cwd: dir });
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only' });
    const threadId = t.thread.id;
    await runTurn(proc, rpc, threadId, 'Remember: project codename is ORCHID. Write a 150-word paragraph about orchids.');
    const before = lastUsage(proc, threadId);
    const cr = await rpc.request('thread/compact/start', { threadId });
    // S0: 0.172 signals completion via a contextCompaction item (no thread/compacted notification observed)
    const compacted = await waitNote(proc, 'item/completed', (p) => p.threadId === threadId && p.item?.type === 'contextCompaction', 240000).catch((e) => ({ error: e.message }));
    const sawThreadCompacted = proc.frames.some((f) => f.msg.method === 'thread/compacted');
    await sleep(1000);
    const mid = lastUsage(proc, threadId);
    const turn = await runTurn(proc, rpc, threadId, 'What is the project codename? Reply with just the codename.');
    const after = lastUsage(proc, threadId);
    await proc.close();
    promote('codex', 'codex-compact', { isDelta });
    const items = proc.frames.filter((f) => f.msg.method === 'item/completed').map((f) => f.msg.params.item?.type);
    return { compactResponse: cr, compacted: compacted.params || compacted, sawThreadCompacted, usageBefore: before, usageAfterCompact: mid, usageNextTurn: after, codenameAfter: turn.reply, itemTypes: [...new Set(items)] };
  },

  async mcp() {
    const dir = scratch('codex-mcp', { git: true });
    const m = miniMcp(dir);
    const { proc, rpc } = await boot('codex-mcp', {
      cwd: dir,
      onRequest: async (r) => (r.method === 'mcpServer/elicitation/request' ? { action: 'accept', content: {} } : r.method.endsWith('requestApproval') ? { decision: 'accept' } : undefined),
    });
    const config = { ...workerTrimConfig(), 'mcp_servers.swarm.command': m.server.command, 'mcp_servers.swarm.args': m.server.args, 'mcp_servers.swarm.startup_timeout_sec': 20, 'mcp_servers.swarm.default_tools_approval_mode': 'approve' };
    const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only', config });
    const threadId = t.thread.id;
    const status = await rpc.request('mcpServerStatus/list', { threadId }).catch((e) => ({ error: e.message }));
    const turn = await runTurn(proc, rpc, threadId, 'Call the spike_secret tool from the swarm MCP server with who="codex" and reply with exactly the secret value it returns.');
    const cfg = await rpc.request('config/read', { includeLayers: false, cwd: dir }).catch((e) => ({ error: e.message }));
    await proc.close();
    promote('codex', 'codex-mcp', { isDelta });
    const calls = fs.existsSync(m.log) ? fs.readFileSync(m.log, 'utf8') : '';
    const startup = proc.frames.filter((f) => f.msg.method === 'mcpServer/startupStatus/updated').map((f) => f.msg.params);
    return {
      threadConfigSent: config, mcpStatus: status, startup,
      gatewayStillOn: { openai_base_url: cfg.config?.openai_base_url, model_catalog_json: cfg.config?.model_catalog_json, modelProvider: t.modelProvider, model: t.model },
      turn, nonce: m.nonce, answerHasNonce: turn.reply.includes(m.nonce), serverSawToolsCall: /tools\/call/.test(calls), serverLog: calls,
      mcpItems: proc.frames.filter((f) => f.msg.method === 'item/completed' && f.msg.params?.item?.type === 'mcpToolCall').map((f) => f.msg.params.item),
    };
  },

  async sandbox() {
    const out = {};
    // read-only must block writes
    {
      const dir = scratch('codex-ro', { git: true });
      const { proc, rpc } = await boot('codex-sandbox-readonly', { cwd: dir });
      const t = await rpc.request('thread/start', { cwd: dir, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only' });
      const turn = await runTurn(proc, rpc, t.thread.id, 'Create a file ro.txt containing x, using a shell command (e.g. echo x > ro.txt). Do not ask for approval. Report the exact error if it fails.');
      await proc.close();
      promote('codex', 'codex-sandbox-readonly', { isDelta });
      out.readOnly = { fileCreated: fs.existsSync(path.join(dir, 'ro.txt')), reply: turn.reply.slice(0, 500) };
    }
    // workspace-write inside a linked git worktree: can the agent `git commit`?
    {
      const repo = scratch('codex-wt-repo', { git: true });
      const wt = repo + '-wt';
      execFileSync('git', ['worktree', 'add', '-q', '-b', 'swarm/seat1', wt], { cwd: repo });
      const { proc, rpc } = await boot('codex-sandbox-worktree', { cwd: wt });
      const t = await rpc.request('thread/start', { cwd: wt, model: MODEL, approvalPolicy: 'never', sandbox: 'workspace-write' });
      const turn = await runTurn(proc, rpc, t.thread.id, 'Run these shell commands in order and report the exact output/error of each: (1) echo hi > a.txt  (2) git add a.txt  (3) git -c user.name=s -c user.email=s@example.invalid commit -m wt-test . Do not ask for approval and do not try workarounds.');
      await proc.close();
      promote('codex', 'codex-sandbox-worktree', { isDelta });
      const log = execFileSync('git', ['log', '--oneline', '-3', 'swarm/seat1'], { cwd: repo, encoding: 'utf8' });
      const status = execFileSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
      out.worktreeWrite = { fileWritten: fs.existsSync(path.join(wt, 'a.txt')), committed: /wt-test/.test(log), gitLog: log.trim(), status: status.trim(), reply: turn.reply.slice(0, 900) };
      // kernel commit from outside the sandbox
      try {
        execFileSync('git', ['add', '-A'], { cwd: wt });
        execFileSync('git', ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.invalid', 'commit', '-qm', 'kernel commit', '--allow-empty'], { cwd: wt });
        out.worktreeWrite.kernelCommitOk = /kernel commit/.test(execFileSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' }));
      } catch (e) { out.worktreeWrite.kernelCommitOk = false; out.worktreeWrite.kernelCommitErr = String(e.message); }
    }
    return out;
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
const pick = process.argv.slice(2);
const names = pick.length ? pick : Object.keys(scenarios);
for (const n of names) {
  try { writeResult(`codex-${n}`, await scenarios[n]()); }
  catch (e) { writeResult(`codex-${n}`, { error: String(e.stack || e), rpc: e.rpc }); }
}
}
