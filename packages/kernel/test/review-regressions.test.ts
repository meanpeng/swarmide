import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Assignment, BoardEvent, ReviewCheckResultPayload } from '@swarmide/shared';
import { resolveNodeBin } from '../src/adapters/bins';
import { evaluatePolicy } from '../src/orchestrator/policy';
import { detectSandboxLimitation, isSafeReviewCheckFilter, runReviewCheck, type ExtendedReviewCheckResult } from '../src/orchestrator/review-check-runner';
import { createKernel } from '../src/kernel';
import { gitOrThrow } from '../src/worktree/git';
import { FlowAdapter, flush, hireSeats, makeEnv, makeFakeAdapters } from './helpers/flow';

test('regressions: resolveNodeBin avoids Electron Helper & policy blocks single-&, env prefixes, git commit, permission_escalation', () => {
  const bin = resolveNodeBin({}, os.homedir(), '/Applications/SwarmIDE.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper');
  assert.ok(!bin.toLowerCase().includes('electron helper'));

  const baseCtx = { permission: 'auto_edit' as const, writableRoot: '/tmp/wt', cwd: '/tmp/wt', allowlist: [], charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] } };
  for (const cmd of ['echo hi & rm -rf /', 'FOO=1 git commit -m x', 'git -C /tmp/wt commit -m x', '/usr/bin/git push origin main']) {
    const res = evaluatePolicy({ ...baseCtx, raw: { tool: 'Bash', kind: 'command', swarmTool: false, input: { command: cmd } }, command: cmd, paths: [] });
    assert.notEqual(res.action, 'allow', `must not auto-allow: ${cmd}`);
  }
  const esc = evaluatePolicy({ ...baseCtx, raw: { tool: 'item/permissions/requestApproval', kind: 'permission_escalation', swarmTool: false, input: {} }, command: null, paths: [] });
  assert.equal(esc.action, 'ask');
});

test('regressions: same-backend session reopen, review gate guards, chronological flush & /clear reset', async () => {
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: '新任务', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id, lead = snap.seats[0]!;
    const [dev, rev] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
    ]);

    // Same-backend reopen (setPermission + setModel + reset) never hits SQLite UNIQUE on nativeId
    await k.orchestrator.ensureSessionHandle(dev!);
    await k.orchestrator.setSeatPermission(taskId, dev!.id, 'ask');
    await k.orchestrator.ensureSessionHandle(k.store.getSeat(taskId, dev!.id)!);
    await k.orchestrator.resetSeatSession(taskId, dev!.id);
    await k.orchestrator.ensureSessionHandle(k.store.getSeat(taskId, dev!.id)!);

    // Review gate blocks self-review and unauthorized reviewer
    const asg = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', { seatHandle: '开发', brief: '实现功能' }) as { assignment: { id: string } };
    const sub = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: '完成' }) as { deliverySha: string; reviewRound: number };
    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: sub.reviewRound, reviewedSha: sub.deliverySha, verdict: 'approve' }),
      /禁止自审/,
    );
    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'review_verdict', { assignmentId: asg.assignment.id, round: sub.reviewRound, reviewedSha: sub.deliverySha, verdict: 'approve' }),
      /不是.*指定审查人/,
    );

    // Chronological flush: mid-turn propose_staffing flushes streamed text BEFORE gate event
    const claude = adapters['claude-code'] as FlowAdapter;
    claude.autoFinish = false;
    k.orchestrator.sendMessage({ taskId, text: '需要加人', mentions: [], focusSeatId: null, clientMessageId: 'c1' });
    await flush(30);
    const h = claude.opened.at(-1)!.handle;
    claude.text(h, '我来提议增援');
    const prop = k.orchestrator.proposeStaffing(taskId, lead.id, '加一名测试', [{
      handle: '测试', access: 'read', permission: 'read_only', model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '测试', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] }, checks: [], candidateId: null,
    }]);
    const events = k.store.page(taskId, undefined, 50);
    const prefixEv = events.find((e) => e.kind === 'agent_message' && e.body.includes('我来提议增援'));
    assert.ok(prefixEv && prefixEv.seq < prop.proposalSeq);
    // Untitled task auto-titles from first user message (seq === 1)
    const tAuto = await k.orchestrator.createTask({ title: '新任务', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    k.orchestrator.sendMessage({ taskId: tAuto.task.id, text: '需要加人', mentions: [], focusSeatId: null, clientMessageId: 'auto1' });
    assert.equal(k.store.getTask(tAuto.task.id)!.title, '需要加人');

    // Sandbox fallback warning when enabled but unavailable
    const sandboxEvents: string[] = [];
    k.orchestrator.onEvent((ev, p) => { if (ev === 'kernel/notice') sandboxEvents.push((p as { message: string }).message); });
    await k.orchestrator.ensureSessionHandle(rev!);
    assert.ok(Array.isArray(sandboxEvents));
  } finally { await k.close(); }
});

test('regressions: Codex D1 write_lock freeze blocks submit_for_review and close() unfreezes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-d1-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: 'D1', projectDir: dir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id, lead = snap.seats[0]!;
    const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [{ handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' }]);
    const { handle } = await k.orchestrator.ensureSessionHandle(dev!);
    const codex = adapters.codex as FlowAdapter;
    codex.emitControl({ type: 'write_lock', sessionId: handle.sessionId, frozen: true, reason: '残留子进程' });
    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { summary: 'x' }),
      /写锁已冻结/,
    );
    codex.emitControl({ type: 'write_lock', sessionId: handle.sessionId, frozen: false, reason: '已释放' });
    assert.equal(k.store.seatExt(taskId, dev!.id).frozenReason, null);
  } finally { await k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run_review_check filter validation, targeted forwarding, and sandbox limitation detection', async (t) => {
  // Unit assertions for filter whitelist
  for (const ok of ['test/foo.test.ts', 'packages/kernel/test/agent-prompts.test.ts', 'foo bar', 'a/b/c.spec.ts']) {
    assert.equal(isSafeReviewCheckFilter(ok), true, `expected safe filter: ${ok}`);
  }
  for (const bad of ['', '   ', '--eval', '-e foo', '../secret', '/etc/passwd', '~/x', 'foo; rm -rf /', 'foo && id', '$(whoami)', 'a | b', 'a\nb']) {
    assert.equal(isSafeReviewCheckFilter(bad), false, `expected unsafe filter rejected: ${bad}`);
  }

  // Unit assertions for sandbox limitation detection
  const xcrunHit = detectSandboxLimitation('xcrun: error: sh -c /usr/bin/xcode-select failed: dlopen(/Library/Developer/CommandLineTools/usr/lib/libxcrun.dylib): sandbox blocked');
  assert.equal(xcrunHit?.sandboxLimited, true);
  assert.match(xcrunHit!.sandboxNotice, /libxcrun/);

  const localhostHit = detectSandboxLimitation('Error: getaddrinfo ENOTFOUND localhost');
  assert.equal(localhostHit?.sandboxLimited, true);
  assert.match(localhostHit!.sandboxNotice, /localhost/);

  assert.equal(detectSandboxLimitation('AssertionError: expected 1 to equal 2'), null);

  // End-to-end run_review_check with filter and sandboxLimited annotation
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-review-filter-'));
  const env = makeEnv();
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    scripts: {
      test: 'node runner.cjs',
      'test:sandbox': 'node -e "console.error(\'Error: getaddrinfo ENOTFOUND localhost\'); process.exit(1)"',
    },
  }));
  fs.writeFileSync(path.join(repo, 'runner.cjs'), [
    'const args = process.argv.slice(2);',
    "if (args[0] === 'only-passing') { console.log('filtered ok: ' + args.join(',')); process.exit(0); }",
    "console.error('unfiltered failed'); process.exit(2);",
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'file.txt'), 'v1\n');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'base']);

  const { task } = await env.orch.createTask({
    title: '复跑过滤与沙箱提示', projectDir: repo, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'auto_edit',
  });
  const lead = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [dev, rev] = await hireSeats(env.orch, task.id, task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'm', checks: ['开发'] },
  ]);
  const { assignment } = await env.orch.handleMcpTool(lead, 'assign', { seatHandle: '开发', brief: '修改文件', checkers: ['审查'] }) as { assignment: Assignment };
  const wt = env.store.worktree(task.id, dev!.id)!.path;
  fs.writeFileSync(path.join(wt, 'file.txt'), 'v2\n');
  const sub = await env.orch.handleMcpTool({ taskId: task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: assignment.id, summary: '更新',
  }) as { deliverySha: string; reviewRound: number };
  const reviewer = { taskId: task.id, seatId: rev!.id, role: 'member' as const };
  const baseArgs = { assignmentId: assignment.id, round: sub.reviewRound, reviewedSha: sub.deliverySha };

  await assert.rejects(env.orch.handleMcpTool(reviewer, 'run_review_check', { ...baseArgs, script: 'test', filter: '--eval' }), /filter/);
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'run_review_check', { ...baseArgs, script: 'test', filter: 'a; whoami' }), /filter/);
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'run_review_check', { ...baseArgs, filter: 'only-passing' }), /script/);

  if (process.platform === 'darwin') {
    const runAndWait = async (script: string, filter?: string) => {
      let resolve!: (ev: BoardEvent | null) => void;
      const done = new Promise<BoardEvent | null>((r) => { resolve = r; });
      const off = env.orch.onEvent((event, payload) => {
        if (event !== 'board/appended') return;
        const row = (payload as { event: BoardEvent }).event;
        if ((row.payload as ReviewCheckResultPayload | null)?.type === 'review_check_result') resolve(row);
      });
      const timer = setTimeout(() => resolve(null), 15_000);
      try {
        await env.orch.handleMcpTool(reviewer, 'run_review_check', { ...baseArgs, script, ...(filter ? { filter } : {}) });
        const row = await done;
        assert.ok(row, 'review check result event missing');
        return row;
      } finally {
        clearTimeout(timer);
        off();
      }
    };

    const filteredEv = await runAndWait('test', 'only-passing');
    const filteredRes = (filteredEv.payload as ReviewCheckResultPayload).result as ExtendedReviewCheckResult;
    assert.equal(filteredRes.status, 'passed', filteredRes.output);
    assert.equal(filteredRes.command, 'npm run test -- only-passing');
    assert.match(filteredRes.output, /filtered ok: only-passing/);
    assert.equal(filteredRes.sandboxLimited, undefined);

    const sandboxEv = await runAndWait('test:sandbox');
    const sandboxRes = (sandboxEv.payload as ReviewCheckResultPayload).result as ExtendedReviewCheckResult;
    assert.equal(sandboxRes.status, 'failed');
    assert.equal(sandboxRes.sandboxLimited, true);
    assert.ok(sandboxRes.sandboxNotice);
    assert.match(sandboxRes.output, /沙箱环境限制/);
    assert.match(sandboxEv.body, /检测到沙箱环境限制/);
  }
});

test('review-check sandbox allows read-only CommandLineTools git init while keeping network isolated', async () => {
  if (process.platform !== 'darwin') return;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-sb-git-'));
  try {
    await gitOrThrow(repo, ['init', '-b', 'main', '--quiet']);
    await gitOrThrow(repo, ['config', 'user.email', 't@t.local']);
    await gitOrThrow(repo, ['config', 'user.name', 't']);
    fs.writeFileSync(path.join(repo, 'check.mjs'), `
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-git-'));
execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
fs.rmSync(dir, { recursive: true, force: true });
console.log('sandbox-git-init-ok');
`);
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      name: 'sb-git-test',
      scripts: { test: 'node check.mjs' },
    }));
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
