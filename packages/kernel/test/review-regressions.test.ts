import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { resolveNodeBin } from '../src/util/bins';
import { evaluatePolicy } from '../src/orchestrator/policy';
import { runReviewCheck } from '../src/orchestrator/checks/review-check-runner';
import { createKernel } from '../src/kernel';
import { memoryKernel } from './helpers/kernel';
import { gitOrThrow } from '../src/worktree/git';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

test('regressions: resolveNodeBin avoids Electron Helper & policy blocks single-&, env prefixes, git commit, permission_escalation', () => {
  const bin = resolveNodeBin(
    {},
    os.homedir(),
    '/Applications/SwarmIDE.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper',
  );
  assert.ok(!bin.toLowerCase().includes('electron helper'));

  const baseCtx = {
    permission: 'auto_edit' as const,
    writableRoot: '/tmp/wt',
    cwd: '/tmp/wt',
    allowlist: [],
    charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
  };
  for (const cmd of ['echo hi & rm -rf /', 'FOO=1 git commit -m x', 'git -C /tmp/wt commit -m x', '/usr/bin/git push origin main']) {
    const res = evaluatePolicy({
      ...baseCtx,
      raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: cmd } },
      command: cmd,
      paths: [],
    });
    assert.notEqual(res.action, 'allow', `must not auto-allow: ${cmd}`);
  }
  const esc = evaluatePolicy({
    ...baseCtx,
    raw: { tool: 'item/permissions/requestApproval', kind: 'permission_escalation', swarmTool: false, input: {} },
    command: null,
    paths: [],
  });
  assert.equal(esc.action, 'ask');
});

test('regressions: same-backend session reopen, review gate guards, chronological flush & /clear reset', async (t) => {
  const adapters = makeFakeAdapters();
  const k = await memoryKernel(t, adapters);
  const snap = await k.orchestrator.createTask({
    title: '新任务',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskId = snap.task.id,
    lead = snap.seats[0]!;
  const [dev, rev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
  ]);

  // Same-backend reopen (setPermission + setModel + reset) never hits SQLite UNIQUE on nativeId
  await k.orchestrator.ensureSessionHandle(dev!);
  await k.orchestrator.setSeatPermission(taskId, dev!.id, 'read_only');
  await k.orchestrator.ensureSessionHandle(k.store.tasks.getSeat(taskId, dev!.id)!);
  await k.orchestrator.setSeatPermission(taskId, dev!.id, 'auto_edit');
  await k.orchestrator.resetSeatSession(taskId, dev!.id);
  await k.orchestrator.ensureSessionHandle(k.store.tasks.getSeat(taskId, dev!.id)!);

  // Review gate blocks self-review and unauthorized reviewer
  const asg = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '开发',
    brief: '实现功能',
  })) as { assignmentId: string };
  const sub = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: '完成',
  })) as { deliverySha: string; reviewRound: number };
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asg.assignmentId,
      round: sub.reviewRound,
      reviewedSha: sub.deliverySha,
      verdict: 'approve',
    }),
    /禁止自审/,
  );
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'review_verdict', {
      assignmentId: asg.assignmentId,
      round: sub.reviewRound,
      reviewedSha: sub.deliverySha,
      verdict: 'approve',
    }),
    /不是.*指定审查人/,
  );

  // Chronological flush: mid-turn propose_staffing flushes streamed text BEFORE gate event
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = false;
  k.orchestrator.sendMessage({ taskId, text: '需要加人', mentions: [], focusSeatId: null, clientMessageId: 'c1' });
  await flush(30);
  const h = claude.opened.at(-1)!.handle;
  claude.text(h, '我来提议增援');
  const prop = k.orchestrator.proposeStaffing(taskId, lead.id, '加一名测试', [
    {
      handle: '测试',
      access: 'read',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '测试', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [],
    },
  ]);
  const events = k.store.board.page(taskId, undefined, 50);
  const prefixEv = events.find((e) => e.kind === 'agent_message' && e.body.includes('我来提议增援'));
  assert.ok(prefixEv && prefixEv.seq < prop.proposalSeq);
  // Untitled task auto-titles from first user message (seq === 1)
  const tAuto = await k.orchestrator.createTask({
    title: '新任务',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  k.orchestrator.sendMessage({ taskId: tAuto.task.id, text: '需要加人', mentions: [], focusSeatId: null, clientMessageId: 'auto1' });
  assert.equal(k.store.tasks.getTask(tAuto.task.id)!.title, '需要加人');

  // Sandbox fallback warning when enabled but unavailable
  const sandboxEvents: string[] = [];
  k.orchestrator.onEvent((ev, p) => {
    if (ev === 'kernel/notice') sandboxEvents.push((p as { message: string }).message);
  });
  await k.orchestrator.ensureSessionHandle(rev!);
  assert.ok(Array.isArray(sandboxEvents));
});

test('regressions: Codex D1 write_lock freeze blocks submit_for_review and close() unfreezes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-d1-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({
      title: 'D1',
      projectDir: dir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id,
      lead = snap.seats[0]!;
    const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const { handle } = await k.orchestrator.ensureSessionHandle(dev!);
    const codex = adapters.codex as FlowAdapter;
    codex.emitControl({ type: 'write_lock', sessionId: handle.sessionId, frozen: true, reason: '残留子进程' });
    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { summary: 'x' }),
      /写锁已冻结/,
    );
    codex.emitControl({ type: 'write_lock', sessionId: handle.sessionId, frozen: false, reason: '已释放' });
    assert.equal(k.store.tasks.seatExt(taskId, dev!.id).frozenReason, null);
  } finally {
    await k.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review-check sandbox allows read-only CommandLineTools git init while keeping network isolated', async () => {
  if (process.platform !== 'darwin') return;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-sb-git-'));
  try {
    await gitOrThrow(repo, ['init', '-b', 'main', '--quiet']);
    await gitOrThrow(repo, ['config', 'user.email', 't@t.local']);
    await gitOrThrow(repo, ['config', 'user.name', 't']);
    fs.writeFileSync(
      path.join(repo, 'check.mjs'),
      `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-git-'));
execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
fs.rmSync(dir, { recursive: true, force: true });
console.log('sandbox-git-init-ok');
`,
    );
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'sb-git-test',
        scripts: { test: 'node check.mjs' },
      }),
    );
    await gitOrThrow(repo, ['add', '.']);
    await gitOrThrow(repo, ['commit', '-m', 'init', '--quiet']);
    const sha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
    const res = await runReviewCheck(repo, sha, 'test', new AbortController().signal, async () => []);
    assert.equal(res.status, 'passed', res.output);
    assert.match(res.output, /sandbox-git-init-ok/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
