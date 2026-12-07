import { gatesInLane } from './helpers/attention';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  parseGatePayload,
  type BoardSeq, type ExperienceId, type RosterChangeGatePayload, type SeatId, type SeatRevisedPayload, type TaskId,
} from '@swarmide/shared';
import { SCHEMA_VERSION } from '../src/db/database';
import { Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { toolsForRole } from '../src/mcp/tools';
import { effectiveSeatPermission } from '../src/orchestrator/context';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { FlowAdapter, flush, hireSeats, makeEnv, makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

function mkRepo(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(base, 'repo'), wtRoot = path.join(base, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  return { base, repo, wtRoot, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

async function until<T>(fn: () => T | undefined | null, label: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v !== undefined && v !== null) return v;
    await flush(15);
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('ephemeral isolation: dual tasks, same-name permanent coexistence, private experience barrier, task-only MCP dismiss & promoted rollback safety', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-ephemeral-');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-eph-data-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const t1 = await k.orchestrator.createTask({ title: '任务A', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access' });
  const t2 = await k.orchestrator.createTask({ title: '任务B', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const lead2 = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };

  // 1. Hire ephemeral member in Task A -> NOT in workspace_members, NOT propagated to Task B
  const ephRes = await k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
    rationale: '临时摸底',
    rows: [{
      handle: '侦察', ephemeral: true, access: 'read', permission: 'read_only',
      model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
      charter: { responsibility: '临时源码摸底', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [], candidateId: null,
    }],
  }) as { seats: Array<{ id: SeatId; handle: string; ephemeral?: boolean }> };
  const ephA = k.store.tasks.getSeat(t1.task.id, ephRes.seats[0]!.id)!;
  assert.equal(ephA.ephemeral, true);
  assert.equal(k.store.tasks.workspaceMembers(repo).length, 0);
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '侦察'), null);

  // 2. Hire permanent member with the SAME handle in Task B -> coexists cleanly without overwriting Task A's ephemeral seat
  const [permB] = await hireSeats(k.orchestrator, t2.task.id, t2.task.leadSeatId, [
    { handle: '侦察', access: 'read', backend: 'codex', modelId: 'gpt-6.2-astra' },
  ]);
  assert.equal(permB!.ephemeral, false);
  assert.equal(k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '侦察'), true);
  // Task A still has its original ephemeral seat
  assert.equal(k.store.tasks.seatByHandle(t1.task.id, '侦察')?.id, ephA.id);
  assert.equal(k.store.tasks.seatByHandle(t1.task.id, '侦察')?.ephemeral, true);

  // Ephemeral cannot be proposed with an already-on-roster handle
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
      rows: [{
        handle: '侦察', ephemeral: true, access: 'read', permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
        charter: { responsibility: '重名临时', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      }],
    }),
    /already in use|重名/,
  );

  // 3. Private experience isolation for ephemeral seat
  const sharedExp = await k.orchestrator.createExperience({
    projectDir: repo, scope: 'shared', category: 'convention', title: '全局规范', detail: '共享规则', paths: ['src/shared.ts'],
  });
  const seatExp = await k.orchestrator.createExperience({
    projectDir: repo, scope: 'seat', seatHandle: '侦察', category: 'pitfall', title: '常驻侦察私有坑', detail: '仅常驻可见', paths: ['src/shared.ts'],
  });
  // The ephemeral seat gets shared-only guidance and no inventory.
  const ephPromptSection = (await k.orchestrator.experience.buildPromptSection(t1.task, ephA))!;
  assert.match(ephPromptSection, /只?可查公共经验/);
  assert.doesNotMatch(ephPromptSection, /全局规范/);
  assert.doesNotMatch(ephPromptSection, /常驻侦察私有坑/);
  // Recall for ephemeral excludes seat-private experience
  const ephRecall = await k.orchestrator.experience.recallForTurn({
    task: t1.task, seat: ephA, sessionId: 's_eph', text: '看看 src/shared.ts 私有坑', paths: ['src/shared.ts'],
  });
  assert.deepEqual(ephRecall?.entries.map((e) => e.id), [sharedExp.id]);
  // MCP experience_search / experience_get / experience_record barriers
  const searchSeat = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_search', { scope: 'seat' }) as { entries: unknown[]; note?: string };
  assert.equal(searchSeat.entries.length, 0);
  assert.match(searchSeat.note ?? '', /临时成员/);
  const getBoth = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_get', { ids: [sharedExp.id, seatExp.id] }) as { entries: Array<{ id: ExperienceId }> };
  assert.deepEqual(getBoth.entries.map((e) => e.id), [sharedExp.id]);
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_record', {
      action: 'create', scope: 'seat', category: 'pitfall', title: '试图写私有经验', detail: '不应成功',
    }),
    /临时成员禁止写入/,
  );

  // 4. Rename ephemeral in Task A does NOT touch Task B's permanent member, workspace roster, or experiences
  await k.orchestrator.renameSeat(t1.task.id, ephA.id, '临时探针');
  assert.equal(k.store.tasks.getSeat(t1.task.id, ephA.id)?.handle, '临时探针');
  assert.equal(k.store.tasks.getSeat(t2.task.id, permB!.id)?.handle, '侦察');
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '侦察')?.id, permB!.memberId);
  assert.equal(k.store.experience.get(seatExp.id)?.seatHandle, '侦察');

  // Re-create same-name ephemeral in Task A after renaming Task B's permB -> test Task B cascade dismiss doesn't hurt Task A ephemeral!
  await k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
    rows: [{
      handle: '临时同代隔离', ephemeral: true, access: 'read', permission: 'read_only',
      model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
      charter: { responsibility: '临时只读', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [], candidateId: null,
    }],
  });
  const ephIso = k.store.tasks.seatByHandle(t1.task.id, '临时同代隔离')!;
  const [permIso] = await hireSeats(k.orchestrator, t2.task.id, t2.task.leadSeatId, [
    { handle: '临时同代隔离', access: 'read', backend: 'codex', modelId: 'gpt-6.2-astra' },
  ]);
  await k.orchestrator.dismissSeat(t2.task.id, permIso!.id, true, { cascadeWorkspaceRoster: true });
  assert.equal(k.store.tasks.getSeat(t2.task.id, permIso!.id)?.lifecycle, 'dismissed');
  assert.equal(k.store.tasks.getSeat(t1.task.id, ephIso.id)?.lifecycle, 'active');

  // 5. MCP dismiss is task-only (preserves workspace_members and suppresses fillFromRoster in this task)
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead2, 'dismiss', { seatHandle: '侦察', scope: 'workspace' }),
    /revise_roster/,
  );
  await k.orchestrator.handleMcpTool(lead2, 'dismiss', { seatHandle: '侦察' });
  assert.equal(k.store.tasks.getSeat(t2.task.id, permB!.id)?.lifecycle, 'dismissed');
  assert.equal(k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '侦察'), true);
  // Trigger fillFromRoster in Task B (via rejecting a staffing proposal) -> must NOT re-add dismissed generation!
  const rejProp = k.orchestrator.proposeStaffing(t2.task.id, t2.task.leadSeatId, '测试拒绝', [{
    handle: '新测试岗', access: 'read', permission: 'read_only',
    model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: null },
    charter: { responsibility: '测试', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    checks: [], candidateId: null,
  }]);
  await k.orchestrator.decideStaffing({ taskId: t2.task.id, proposalSeq: rejProp.proposalSeq, decision: 'reject' });
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '侦察'), null);

  // 6. Promote ephemeral member to workspace & verify projectless promotion rejection
  const tNoProj = await k.orchestrator.createTask({ title: '纯单聊', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access' });
  await k.orchestrator.handleMcpTool({ taskId: tNoProj.task.id, seatId: tNoProj.task.leadSeatId, role: 'lead' }, 'propose_staffing', {
    rows: [{
      handle: '单聊临时', ephemeral: true, access: 'read', permission: 'read_only',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '单聊辅助', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [], candidateId: null,
    }],
  });
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: tNoProj.task.id, seatId: tNoProj.task.leadSeatId, role: 'lead' }, 'revise_roster', {
      rationale: '尝试无目录转正', changes: [{ seat: '单聊临时', patch: { ephemeral: false } }],
    }),
    /未绑定工作区目录/,
  );

  // Capture a task checkpoint on Task A before hiring + promoting an ephemeral member, then rollback Task A
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = true;
  k.orchestrator.sendMessage({ taskId: t1.task.id, text: '先记检查点', mentions: [], focusSeatId: null, clientMessageId: 'cp_eph_1' });
  const cpEvent = await until(
    () => k.store.board.page(t1.task.id, undefined, 20).find((e) => e.kind === 'agent_message' && e.from.kind === 'seat' && e.from.seatId === t1.task.leadSeatId),
    'lead checkpoint event',
  );
  assert.ok(cpEvent);

  const ephToPromote = await k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
    rows: [{
      handle: '可转正开发', ephemeral: true, access: 'write', permission: 'full_access',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: '核心实现', deliverables: [], ownedPaths: ['src/'], forbidden: [], autoApproveCommands: [] },
      checks: [], candidateId: null,
    }],
  }) as { seats: Array<{ id: SeatId }> };
  const promotedId = ephToPromote.seats[0]!.id;
  assert.equal(k.store.tasks.getSeat(t1.task.id, promotedId)?.ephemeral, true);
  // Promote in full_access mode -> workspace_members permission MUST be clamped to auto_edit (never full_access!)
  await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '表现优秀转正入册',
    changes: [{ seat: '可转正开发', patch: { ephemeral: false } }],
  });
  assert.equal(k.store.tasks.getSeat(t1.task.id, promotedId)?.ephemeral, false);
  const wmPromoted = k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '可转正开发');
  assert.ok(wmPromoted);
  assert.equal(wmPromoted.permission, 'auto_edit');
  assert.ok(k.store.tasks.seatByHandle(t2.task.id, '可转正开发'), 'promoted seat propagates to Task B');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '可转正开发')?.permission, 'auto_edit');

  // Rollback Task A to before hiring -> dismisses local seat in Task A, PRESERVES global workspace_members & Task B copy!
  await k.orchestrator.rollbackTurn({ taskId: t1.task.id, turnSeq: cpEvent.seq, mode: 'keep_changes', confirmed: true });
  assert.equal(k.store.tasks.getSeat(t1.task.id, promotedId)?.lifecycle, 'dismissed');
  assert.ok(k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '可转正开发'), 'global roster preserved after rollback of promoted ephemeral seat');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '可转正开发')?.lifecycle, 'active');
  void claude;
});

test('revise_roster approval flow: gate card, CAS conflict, busy conflict, double-click idempotency, supersede on re-propose, cross-task idle-only sync & full_access cap', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-revise-');
  const adapters = makeFakeAdapters();
  const codex = adapters.codex as FlowAdapter;
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  const rpc = new RpcDispatcher(k.orchestrator);
  t.after(async () => { await k.close(); cleanup(); });

  const tA = await k.orchestrator.createTask({ title: '任务甲', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const tB = await k.orchestrator.createTask({ title: '任务乙', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const tC = await k.orchestrator.createTask({ title: '任务丙', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const leadA = { taskId: tA.task.id, seatId: tA.task.leadSeatId, role: 'lead' as const };
  const leadB = { taskId: tB.task.id, seatId: tB.task.leadSeatId, role: 'lead' as const };

  // Hire permanent member in Task A with permission=full_access -> workspace_members MUST clamp to auto_edit
  const propFull = k.orchestrator.proposeStaffing(tA.task.id, tA.task.leadSeatId, '招聘开发', [{
    handle: '内核开发', access: 'write', permission: 'full_access',
    model: { backend: 'codex', modelId: 'gpt-5', effort: null },
    charter: { responsibility: '实现内核', deliverables: [], ownedPaths: ['packages/kernel/**'], forbidden: [], autoApproveCommands: [] },
    checks: [], candidateId: null,
  }]);
  await k.orchestrator.decideStaffing({ taskId: tA.task.id, proposalSeq: propFull.proposalSeq, decision: 'approve' });
  const devA = k.store.tasks.seatByHandle(tA.task.id, '内核开发')!;
  const devB = k.store.tasks.seatByHandle(tB.task.id, '内核开发')!;
  const devC = k.store.tasks.seatByHandle(tC.task.id, '内核开发')!;
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '内核开发')?.permission, 'auto_edit');
  assert.equal(devB.permission, 'auto_edit');
  assert.equal(devC.permission, 'auto_edit');

  // Verify effectiveSeatPermission always enforces read_only for access=read regardless of leadFullAccess
  const [roSeat] = await hireSeats(k.orchestrator, tA.task.id, tA.task.leadSeatId, [
    { handle: '只读审查', access: 'read', backend: 'antigravity', modelId: 'gemini-4' },
  ]);
  assert.equal(effectiveSeatPermission({ ...roSeat!, permission: 'ask' }, false), 'read_only');
  assert.equal(effectiveSeatPermission({ ...roSeat!, permission: 'auto_edit' }, true), 'read_only');

  // Reject illegal patch fields: access switch & full_access permission
  await assert.rejects(
    k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
      rationale: '非法切读写', changes: [{ seat: '内核开发', patch: { access: 'read' } }],
    }),
    /原位切换读写权限/,
  );
  await assert.rejects(
    k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
      rationale: '非法全放行', changes: [{ seat: '内核开发', patch: { permission: 'full_access' } }],
    }),
    /full_access/,
  );

  // Mark devA as participated in Task A (post on board), leave devC completely unused idle copy
  await k.orchestrator.handleMcpTool({ taskId: tA.task.id, seatId: devA.id, role: 'member' }, 'board_post', { text: '已在任务甲开工', silent: true });

  // 1. Propose #1 from Task B (copy) -> creates pending roster_change gate
  const p1 = await k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
    rationale: '第一次修订',
    changes: [{ seat: '内核开发', patch: { charter: { responsibility: '架构设计修订1' } } }],
  }) as { gateSeq: BoardSeq; status: string };
  assert.equal(p1.status, 'pending');
  const snapB = k.orchestrator.getTaskSnapshot(tB.task.id);
  assert.ok(gatesInLane(snapB, 'decision')?.some((g) => g.detail.type === 'roster_change' && g.id === p1.gateSeq));
  assert.equal(parseGatePayload(k.store.board.getEvent(tB.task.id, p1.gateSeq)!.payload)?.type, 'roster_change');

  // 2. Propose #2 for same seat -> automatically supersedes #1
  const p2 = await k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
    rationale: '改为架构设计并换模型',
    changes: [{
      seat: '内核开发',
      patch: {
        charter: { responsibility: '系统架构设计', ownedPaths: ['packages/shared/**', 'packages/kernel/**'] },
        permission: 'ask',
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
      },
    }],
  }) as { gateSeq: BoardSeq };
  assert.equal((k.store.board.getEvent(tB.task.id, p1.gateSeq)!.payload as RosterChangeGatePayload).status, 'superseded');

  // 3. Switching Task B lead to full_access MUST NOT steal decisionOwner of existing pending roster_change gate
  await k.orchestrator.setSeatPermission(tB.task.id, tB.task.leadSeatId, 'full_access', true);
  assert.equal((k.store.board.getEvent(tB.task.id, p2.gateSeq)!.payload as RosterChangeGatePayload).decisionOwner, undefined);
  await k.orchestrator.setSeatPermission(tB.task.id, tB.task.leadSeatId, 'ask');

  // 4. Busy member blocks approval with conflict AND keeps gate pending
  codex.autoFinish = false;
  k.orchestrator.sendMessage({
    taskId: tB.task.id, text: '@内核开发 临时跑一轮',
    mentions: [{ seatId: devB.id, handle: '内核开发', start: 0, end: 5 }], focusSeatId: null, clientMessageId: 'busy_1',
  });
  const busyTurn = await until(() => codex.sent.find((s) => s.input.text.includes('临时跑一轮')), 'busy devB turn');
  assert.equal(k.store.tasks.getSeat(tB.task.id, devB.id)?.runtime, 'running');
  await assert.rejects(
    rpc.call('seat/decideRosterChange', { taskId: tB.task.id, gateSeq: p2.gateSeq, decision: 'approve' }),
    /正在工作|未空闲|待其空闲/,
  );
  assert.equal((k.store.board.getEvent(tB.task.id, p2.gateSeq)!.payload as RosterChangeGatePayload).status, 'pending');
  // Finish busy turn
  codex.finish(busyTurn.handle);
  codex.autoFinish = true;
  await until(() => k.store.tasks.getSeat(tB.task.id, devB.id)?.runtime === 'idle' ? true : null, 'devB idle');

  // 5. Concurrent double-click approval -> idempotent, applied once, preserves original memberId, refreshes idle devC, notifies active devA!
  const originalMemberId = k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '内核开发')!.id;
  const segsBefore = k.store.talent.segmentsOfSeat(tB.task.id, devB.id).length;
  const idleSegmentsBefore = k.store.talent.segmentsOfSeat(tC.task.id, devC.id).length;
  const [r1, r2] = await Promise.all([
    rpc.call('seat/decideRosterChange', { taskId: tB.task.id, gateSeq: p2.gateSeq, decision: 'approve' }),
    rpc.call('seat/decideRosterChange', { taskId: tB.task.id, gateSeq: p2.gateSeq, decision: 'approve' }),
  ]);
  assert.equal(r1.status, 'approved');
  assert.equal(r2.status, 'approved');
  assert.equal(r1.receiptSeq, r2.receiptSeq);
  assert.equal(r1.auditSeq, r2.auditSeq);

  // Model segment switched properly (not raw updateSeat)
  assert.equal(k.store.talent.segmentsOfSeat(tB.task.id, devB.id).length, segsBefore + 1);
  // Original memberId preserved
  const wmAfter = k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '内核开发')!;
  assert.equal(wmAfter.id, originalMemberId);
  assert.equal(wmAfter.charter.responsibility, '系统架构设计');
  assert.equal(wmAfter.permission, 'ask');
  assert.equal(wmAfter.model.modelId, 'gpt-6.2-astra');

  // Unused idle copy devC IS refreshed in place
  const devCAfter = k.store.tasks.getSeat(tC.task.id, devC.id)!;
  assert.equal(devCAfter.charter.responsibility, '系统架构设计');
  assert.equal(devCAfter.permission, 'ask');
  assert.equal(devCAfter.model.modelId, 'gpt-6.2-astra');
  assert.equal(devCAfter.memberId, originalMemberId);
  assert.equal(k.store.talent.segmentsOfSeat(tC.task.id, devC.id).length, idleSegmentsBefore + 1);

  // Active participated devA is NOT hot-modified, and Task A got a board notice
  const devAAfter = k.store.tasks.getSeat(tA.task.id, devA.id)!;
  assert.equal(devAAfter.charter.responsibility, '实现内核');
  assert.ok(k.store.board.page(tA.task.id, undefined, 20).some((e) => e.kind === 'system' && e.body.includes('未热改')));

  // Audit event seat_revised exists
  const auditEv = k.store.board.getEvent(tB.task.id, r1.auditSeq!)!;
  assert.equal((auditEv.payload as SeatRevisedPayload).type, 'seat_revised');

  // 6. CAS drift detection: propose #3, mutate seat before approval -> approval returns superseded
  const p3 = await k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
    rationale: '准备再改职责',
    changes: [{ seat: '内核开发', patch: { charter: { responsibility: '后端实现' } } }],
  }) as { gateSeq: BoardSeq };
  await k.orchestrator.setSeatPermission(tB.task.id, devB.id, 'auto_edit');
  const drifted = await rpc.call('seat/decideRosterChange', { taskId: tB.task.id, gateSeq: p3.gateSeq, decision: 'approve' });
  assert.equal(drifted.status, 'superseded');
  assert.match(drifted.reason ?? '', /权限档位已变化/);
  assert.equal((k.store.board.getEvent(tB.task.id, p3.gateSeq)!.payload as RosterChangeGatePayload).status, 'superseded');

  // 7. Reject path
  const p4 = await k.orchestrator.handleMcpTool(leadB, 'revise_roster', {
    rationale: '准备拒绝',
    changes: [{ seat: '内核开发', patch: { charter: { responsibility: '不会被应用' } } }],
  }) as { gateSeq: BoardSeq };
  const rejRes = await rpc.call('seat/decideRosterChange', { taskId: tB.task.id, gateSeq: p4.gateSeq, decision: 'reject' });
  assert.equal(rejRes.status, 'rejected');
  assert.equal(k.store.tasks.getSeat(tB.task.id, devB.id)?.charter.responsibility, '系统架构设计');

  // 8. Startup recovery reconciles stuck 'applying' roster_change gate
  const stuckGate = k.store.gates.appendGate({
    taskId: tB.task.id, from: { kind: 'seat', seatId: tB.task.leadSeatId },
    body: '卡在应用中的成员变更',
    payload: {
      type: 'roster_change', status: 'applying', rationale: '崩溃模拟',
      seatIds: [devB.id], items: [], fingerprints: [],
    },
    createdAt: Date.now(),
  });
  await k.orchestrator.reconcileOnStartup();
  assert.equal((k.store.board.getEvent(tB.task.id, stuckGate.seq)!.payload as RosterChangeGatePayload).status, 'superseded');
});

test('merge pre-checks (open assignment/review even when idle), independent per-ID experience migration with dedup & mirror refresh', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-merge-');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-merge-data-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, orchestrator: { experienceMirrorEnabled: true }, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const t1 = await k.orchestrator.createTask({ title: '合并任务1', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access' });
  const t2 = await k.orchestrator.createTask({ title: '合并任务2', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access' });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const lead2 = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };

  const [devOld, devNew, reviewer] = await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '旧开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '新开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查员', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['旧开发'] },
  ]);

  // Create open assignment in Task 2 for copy of 旧开发 -> finish its turn so runtime=idle, merge MUST STILL be blocked!
  const codex = adapters.codex as FlowAdapter;
  const asg2 = await k.orchestrator.handleMcpTool(lead2, 'assign', { title: '测试派活', seatHandle: '旧开发', brief: '任务2未结派活' }) as { assignmentId: string };
  const turn2 = await until(() => codex.sent.find((s) => s.input.text.includes('任务2未结派活')), 'task2 assign turn');
  codex.finish(turn2.handle);
  await until(() => k.store.tasks.seatByHandle(t2.task.id, '旧开发')?.runtime === 'idle' ? true : null, 'task2 旧开发 idle');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '旧开发')?.runtime, 'idle');
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
      rationale: '合并重复开发岗',
      changes: [{ seat: '旧开发', dismiss: { mergeInto: '新开发' } }],
    }),
    /未结派活|待审交付/,
  );

  // Settle assignment in Task 2
  k.store.workflow.updateAssignment(t2.task.id, asg2.assignmentId as never, { state: 'accepted' }, Date.now());

  // Seed seat experiences on both 旧开发 and 新开发 (including duplicate title+category and pinned unique entry)
  const expDupTarget = await k.orchestrator.createExperience({
    projectDir: repo, scope: 'seat', seatHandle: '新开发', category: 'pitfall',
    title: 'SQLite 事务锁', detail: '基础说明', paths: ['src/a.ts'], pinned: false, sourceSeatHandle: '新开发',
  });
  const expDupSource = await k.orchestrator.createExperience({
    projectDir: repo, scope: 'seat', seatHandle: '旧开发', category: 'pitfall',
    title: 'SQLite 事务锁', detail: '补充避坑细节', paths: ['src/b.ts'], pinned: true, sourceSeatHandle: '旧开发',
  });
  const expUniqueSource = await k.orchestrator.createExperience({
    projectDir: repo, scope: 'seat', seatHandle: '旧开发', category: 'playbook',
    title: '回归测试套路', detail: '先跑最小用例再跑全仓', paths: ['test/'], pinned: true, sourceSeatHandle: '旧开发',
  });
  const verBefore = k.store.experience.getVersion(expUniqueSource.id);

  // Track experience/updated events to verify BOTH source and target handles are notified
  const updatedHandles: string[] = [];
  k.orchestrator.onEvent((event, payload) => {
    if (event === 'experience/updated' && (payload as { seatHandle?: string | null }).seatHandle) {
      updatedHandles.push((payload as { seatHandle: string }).seatHandle);
    }
  });

  // Execute combined batch in full_access mode: revise target charter + merge source into target atomically!
  const res = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '将旧开发合并进新开发并扩充职责',
    changes: [
      { seat: '新开发', patch: { charter: { responsibility: '合并后的统一开发职责' } } },
      { seat: '旧开发', dismiss: { mergeInto: '新开发', discardUnmergedWork: true } },
    ],
  }) as { status: string; auditSeq: BoardSeq; applied: Array<{ kind: string; migratedExperiences?: number; deduplicatedExperiences?: number }> };

  assert.equal(res.status, 'approved');
  const dismissApplied = res.applied.find((a) => a.kind === 'dismiss');
  assert.equal(dismissApplied?.migratedExperiences, 1);
  assert.equal(dismissApplied?.deduplicatedExperiences, 1);
  assert.equal(k.store.tasks.getSeat(t1.task.id, devNew!.id)?.charter.responsibility, '合并后的统一开发职责');
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '新开发')?.charter.responsibility, '合并后的统一开发职责');

  // Source dismissed in BOTH Task 1 and Task 2, removed from workspace_members
  assert.equal(k.store.tasks.getSeat(t1.task.id, devOld!.id)?.lifecycle, 'dismissed');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '旧开发'), null);
  assert.equal(k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '旧开发'), false);

  // Checks transferred: 审查员 now checks 新开发 (in both Task 1, Task 2 and workspace_members)
  assert.ok(k.store.tasks.getSeat(t1.task.id, reviewer!.id)!.checks.includes(devNew!.id));
  assert.ok(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '审查员')!.checksHandles.includes('新开发'));

  // Unique experience migrated by ID, preserving sourceSeatHandle & pinned, incrementing version!
  const moved = k.store.experience.get(expUniqueSource.id)!;
  assert.equal(moved.memberId, devNew!.memberId);
  assert.equal(moved.seatHandle, '新开发');
  assert.equal(moved.sourceSeatHandle, '旧开发');
  assert.equal(moved.pinned, true);
  assert.equal(k.store.experience.getVersion(expUniqueSource.id), verBefore + 1);

  // Duplicate experience merged losslessly into target (preserving pinned + paths) and source soft-expired
  const mergedTarget = k.store.experience.get(expDupTarget.id)!;
  assert.match(mergedTarget.detail, /基础说明[\s\S]*补充避坑细节/);
  assert.deepEqual(mergedTarget.paths.sort(), ['src/a.ts', 'src/b.ts']);
  assert.equal(mergedTarget.pinned, true);
  assert.equal(k.store.experience.get(expDupSource.id)?.status, 'expired');

  // Both sourceHandle and targetHandle notified + mirror refreshed (new target file has migrated entries, old file removed, dirty queue synced)
  assert.ok(updatedHandles.includes('旧开发'));
  assert.ok(updatedHandles.includes('新开发'));
  const mirrorDir = k.orchestrator.experience.getMirrorDir(repo);
  const mirrorFiles = fs.readdirSync(mirrorDir).filter((f) => f.endsWith('.md'));
  assert.equal(mirrorFiles.length, 1);
  const mirrorContent = fs.readFileSync(path.join(mirrorDir, mirrorFiles[0]!), 'utf8');
  assert.match(mirrorContent, /回归测试套路/);
  assert.match(mirrorContent, /SQLite 事务锁/);
  assert.equal(k.store.experience.listMirrorDirtyDirs().length, 0);

  // Audit payload records counts
  const auditPayload = k.store.board.getEvent(t1.task.id, res.auditSeq)!.payload as SeatRevisedPayload;
  assert.equal(auditPayload.type, 'seat_revised');
  assert.equal(auditPayload.totalMigratedExperiences, 1);
  assert.equal(auditPayload.totalDeduplicatedExperiences, 1);
});

test('brainstorm removal & breaking reset: outdated v2 DB with brainstorm tables is safely backed up and reset to the current schema', async (t) => {
  // 1. MCP tools physically exclude brainstorm tools and direct calls are rejected
  assert.equal(toolsForRole('lead').some((tool) => tool.name.includes('brainstorm')), false);
  assert.equal(toolsForRole('member').some((tool) => tool.name.includes('brainstorm')), false);

  const env = makeEnv();
  t.after(env.cleanup);
  const created = await env.orch.createTask({ title: '工具检查', projectDir: null, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'ask' });
  await assert.rejects(
    env.orch.handleMcpTool({ taskId: created.task.id, seatId: created.task.leadSeatId, role: 'lead' }, 'start_brainstorm', { topic: 'x', participants: [] }),
    /unknown MCP tool/,
  );

  // 2. Build a v2 SQLite database with legacy brainstorm tables -> opening via v3 Store backs it up and resets to clean v3
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-legacy-bs-'));
  const dbPath = path.join(tmpDir, 'kernel.sqlite');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '2');
    CREATE TABLE brainstorms (id TEXT PRIMARY KEY, topic TEXT NOT NULL);
    INSERT INTO brainstorms VALUES ('bs_open', '缓存架构旧主题');
  `);
  rawDb.close();

  const upgraded = new Store(dbPath);
  try {
    const db = databaseForTest(upgraded);
    assert.ok(db.rebuiltFromBackup && fs.existsSync(db.rebuiltFromBackup));
    assert.equal(upgraded.getMeta('schema_version'), SCHEMA_VERSION);
    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name));
    assert.equal(tables.includes('brainstorms'), false);
    assert.equal(tables.includes('brainstorm_entries'), false);
    assert.equal(upgraded.tasks.listTasks(true).length, 0);
  } finally {
    upgraded.close();
  }
});

test('check_resources includeRoster (on-demand) & report_done optional assignmentId disambiguation for concurrent read-only work', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-obs-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => { await k.close(); cleanup(); });

  const { task } = await k.orchestrator.createTask({ title: '可观测与幕僚测试', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access' });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };

  await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rows: [
      {
        handle: '架构幕僚', access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
        charter: { responsibility: '架构权衡与反例分析', deliverables: [], ownedPaths: ['packages/kernel/**'], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
      {
        handle: '临时侦察', ephemeral: true, access: 'read', permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
        charter: { responsibility: '源码快速摸底', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
    ],
  });
  const advisor = k.store.tasks.seatByHandle(task.id, '架构幕僚')!;
  const scout = k.store.tasks.seatByHandle(task.id, '临时侦察')!;

  // Seed 1 shared + 2 seat experiences for 架构幕僚 + 1 seat experience for 临时侦察 (stale/unrelated)
  await k.orchestrator.createExperience({ projectDir: repo, scope: 'shared', category: 'convention', title: '共享经验', detail: '内容', paths: [] });
  await k.orchestrator.createExperience({ projectDir: repo, scope: 'seat', seatHandle: '架构幕僚', category: 'pitfall', title: '幕僚坑1', detail: '内容', paths: [] });
  await k.orchestrator.createExperience({ projectDir: repo, scope: 'seat', seatHandle: '架构幕僚', category: 'playbook', title: '幕僚套路2', detail: '内容', paths: [] });
  await k.orchestrator.createExperience({ projectDir: repo, scope: 'seat', seatHandle: '临时侦察', category: 'pitfall', title: '同名遗留', detail: '内容', paths: [] });

  // Default check_resources (includeRoster omitted/false) stays lightweight
  const light = await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeProfiles: false }) as {
    activeSeats: Array<Record<string, unknown>>;
  };
  assert.equal(light.activeSeats.find((s) => s.handle === '架构幕僚')?.responsibility, undefined);
  assert.equal(light.activeSeats.find((s) => s.handle === '架构幕僚')?.visibleExperiences, undefined);

  // Assign TWO concurrent read-only assignments to 架构幕僚
  const a1 = await k.orchestrator.handleMcpTool(leadCtx, 'assign', { title: '测试派活', seatHandle: '架构幕僚', brief: '评审方案一' }) as { assignmentId: string };
  const a2 = await k.orchestrator.handleMcpTool(leadCtx, 'assign', { title: '测试派活', seatHandle: '架构幕僚', brief: '评审方案二' }) as { assignmentId: string };
  await flush(30);

  // check_resources with includeRoster=true returns compact roster profile, busyReason & batch experience counts
  const full = await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeProfiles: false, includeRoster: true }) as {
    activeSeats: Array<{
      handle: string; seatId: string; ephemeral: boolean; responsibility: string; ownedPaths: string[];
      effectivePermission: string; checks: string[]; busyReason: string | null; visibleExperiences: number;
    }>;
  };
  const advInfo = full.activeSeats.find((s) => s.handle === '架构幕僚')!;
  const scoutInfo = full.activeSeats.find((s) => s.handle === '临时侦察')!;
  assert.equal(advInfo.seatId, advisor.id);
  assert.equal(advInfo.ephemeral, false);
  assert.equal(advInfo.responsibility, '架构权衡与反例分析');
  assert.deepEqual(advInfo.ownedPaths, ['packages/kernel/**']);
  assert.equal(advInfo.effectivePermission, 'read_only');
  assert.equal(advInfo.busyReason, '有未结派活');
  assert.equal(advInfo.visibleExperiences, 3); // 1 shared + 2 own

  assert.equal(scoutInfo.seatId, scout.id);
  assert.equal(scoutInfo.ephemeral, true);
  assert.equal(scoutInfo.busyReason, null);
  assert.equal(scoutInfo.visibleExperiences, 1); // ephemeral only sees shared (1), NOT同名遗留!

  // Read-only member holding 2 open assignments MUST specify assignmentId on report_done
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', { summary: '没写单号' }),
    /assignmentId/,
  );

  // Reporting a1 closes only a1.
  const rep1 = await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', {
    assignmentId: a1.assignmentId, summary: '方案一结论与反例',
  }) as { assignmentId?: string };
  assert.equal(rep1.assignmentId, a1.assignmentId);
  assert.equal(k.store.workflow.getAssignment(task.id, a1.assignmentId as never)?.state, 'accepted');
  assert.equal(k.store.workflow.getAssignment(task.id, a2.assignmentId as never)?.state, 'working');
  assert.equal(k.store.talent.kernelEventsOfType(task.id, 'closing_checklist').length, 0);

  // Reporting a2 closes the remaining assignment without a maintenance wake-up.
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', {
    assignmentId: a2.assignmentId, summary: '方案二结论与反例',
  });
  assert.equal(k.store.workflow.getAssignment(task.id, a2.assignmentId as never)?.state, 'accepted');
  assert.equal(k.store.talent.kernelEventsOfType(task.id, 'closing_checklist').length, 0);

  // Read-only member prompt includes report_done(assignmentId) guidance and fits budget
  const roPrompt = buildSystemPrompt(task, advisor, null, false);
  assert.match(roPrompt, /report_done.*assignmentId/);
  assert.ok(Buffer.byteLength(roPrompt) <= 1900);

  // Dismiss 架构幕僚 from THIS task only (preserving workspace roster) -> check_resources(includeRoster=true) exposes unjoinedWorkspaceMembers
  await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: '架构幕僚', scope: 'task' });
  const lightAfterDismiss = await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeProfiles: false }) as {
    unjoinedWorkspaceMembers?: unknown[];
  };
  assert.equal(lightAfterDismiss.unjoinedWorkspaceMembers, undefined);

  const fullAfterDismiss = await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeProfiles: false, includeRoster: true }) as {
    activeSeats: Array<{ handle: string }>;
    unjoinedWorkspaceMembers?: Array<{ handle: string; access: string; effectivePermission: string; visibleExperiences: number; ownedPaths: string[] }>;
  };
  assert.equal(fullAfterDismiss.activeSeats.some((s) => s.handle === '架构幕僚'), false);
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.length, 1);
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.handle, '架构幕僚');
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.access, 'read');
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.effectivePermission, 'read_only');
  assert.deepEqual(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.ownedPaths, ['packages/kernel/**']);
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.visibleExperiences, 3);
});

test('R1 review blockers: read-only checked assignment report_done, batch worktree pre-check atomicity, mid-await permission/CAS/affectedTasks drift, checkSeatIds identity, workspace patch non-clobber & sameGen merge check transfer', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-r1-blockers-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  const rpc = new RpcDispatcher(k.orchestrator);
  t.after(async () => { await k.close(); cleanup(); });

  // ---- Blocker 1: read-only assignment WITH assigned checker must NOT auto-close on report_done ----
  const t1 = await k.orchestrator.createTask({ title: '审查回归', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const [roAuthor, checker] = await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '只读作者', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查人', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['只读作者'] },
  ]);
  const checkedAsg = await k.orchestrator.handleMcpTool(lead1, 'assign', { title: '测试派活', seatHandle: '只读作者', brief: '调研报告需审查' }) as { assignmentId: string };
  assert.deepEqual(k.store.workflow.getAssignment(t1.task.id, checkedAsg.assignmentId as never)?.checkerSeatIds, [checker!.id]);
  // Wait for roAuthor's async session open + autoFinish turn to settle before manual report_done/revise_roster assertions
  await until(
    () => k.store.tasks.getSeat(t1.task.id, roAuthor!.id)?.runtime === 'idle'
      && k.store.board.deliveriesFor(t1.task.id, roAuthor!.id, ['pending', 'delivered']).length === 0 ? true : null,
    'roAuthor turn settled',
  );
  const repChecked = await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: roAuthor!.id, role: 'member' }, 'report_done', { summary: '完成初稿' }) as { note?: string };
  assert.match(repChecked.note ?? '', /submit_for_review/);
  assert.equal(k.store.workflow.getAssignment(t1.task.id, checkedAsg.assignmentId as never)?.state, 'working');
  assert.equal(k.store.talent.kernelEventsOfType(t1.task.id, 'closing_checklist').length, 0);
  // Dismissing roAuthor is still blocked because the checked assignment is open
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead1, 'revise_roster', { rationale: '尝试解雇', changes: [{ seat: '只读作者', dismiss: {} }] }),
    /未结派活|待审交付/,
  );
  k.store.workflow.updateAssignment(t1.task.id, checkedAsg.assignmentId as never, { state: 'accepted' }, Date.now());

  // ---- Blocker 2: non-destructive worktree pre-check preserves A's worktree & files when B fails ----
  const [devA, devB] = await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '写岗甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '写岗乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const wtA = k.store.tasks.getSeat(t1.task.id, devA!.id)!.worktree!;
  const wtB = k.store.tasks.getSeat(t1.task.id, devB!.id)!.worktree!;
  fs.writeFileSync(path.join(wtA.path, 'precious-a.txt'), 'keep me if batch fails\n');
  fs.writeFileSync(path.join(wtB.path, 'dirty-b.txt'), 'unmerged b\n');
  const batchProp = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '批量解雇甲乙',
    changes: [
      { seat: '写岗甲', dismiss: { discardUnmergedWork: true } },
      { seat: '写岗乙', dismiss: { discardUnmergedWork: false } },
    ],
  }) as { gateSeq: BoardSeq };
  await assert.rejects(rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: batchProp.gateSeq, decision: 'approve' }), /未合入的更改/);
  // A stays active, worktree still ready, uncommitted file still on disk, gate stays pending!
  assert.equal(k.store.tasks.getSeat(t1.task.id, devA!.id)?.lifecycle, 'active');
  assert.equal(k.store.runtime.worktree(t1.task.id, devA!.id)?.state, 'ready');
  assert.equal(fs.existsSync(path.join(wtA.path, 'precious-a.txt')), true);
  assert.equal((k.store.board.getEvent(t1.task.id, batchProp.gateSeq)!.payload as RosterChangeGatePayload).status, 'pending');
  fs.rmSync(path.join(wtB.path, 'dirty-b.txt'), { force: true });
  // Reject old batch card cleanly
  await rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: batchProp.gateSeq, decision: 'reject' });

  // ---- Blocker 3 & Blocker 4: mid-await permission drop & mid-await switch_model caught before commit ----
  await k.orchestrator.setSeatPermission(t1.task.id, t1.task.leadSeatId, 'full_access', true);
  let releasePrecheck!: () => void;
  let enteredPrecheck!: () => void;
  const enteredP = new Promise<void>((r) => { enteredPrecheck = r; });
  const gateP = new Promise<void>((r) => { releasePrecheck = r; });
  const origAssertRemovable = k.worktrees.assertRemovableWorktree.bind(k.worktrees);
  let interceptOnce = true;
  t.mock.method(k.worktrees, 'assertRemovableWorktree', async (tid: never, sid: never, opts: { discardUnmergedWork: boolean }) => {
    if (interceptOnce) {
      interceptOnce = false;
      enteredPrecheck();
      await gateP;
    }
    return origAssertRemovable(tid, sid, opts);
  });
  const directDismissP = k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '直通解雇甲', changes: [{ seat: '写岗甲', dismiss: { discardUnmergedWork: true } }],
  });
  await enteredP;
  // Downgrade lead from full_access -> ask WHILE pre-check is awaiting!
  await k.orchestrator.setSeatPermission(t1.task.id, t1.task.leadSeatId, 'ask');
  releasePrecheck();
  await assert.rejects(directDismissP, /完全放行已关闭/);
  assert.equal(k.store.tasks.getSeat(t1.task.id, devA!.id)?.lifecycle, 'active');

  // Now test Blocker 4: mid-await switch_model on B during approval of (dismiss A + patch B model)
  const comboProp = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '解雇甲并改乙模型',
    changes: [
      { seat: '写岗甲', dismiss: { discardUnmergedWork: true } },
      { seat: '写岗乙', patch: { model: { backend: 'antigravity', modelId: 'gemini-4', effort: 'high' } } },
    ],
  }) as { gateSeq: BoardSeq };
  let release2!: () => void;
  let entered2!: () => void;
  const entered2P = new Promise<void>((r) => { entered2 = r; });
  const gate2P = new Promise<void>((r) => { release2 = r; });
  let intercept2 = true;
  t.mock.method(k.worktrees, 'assertRemovableWorktree', async (tid: never, sid: never, opts: { discardUnmergedWork: boolean }) => {
    if (intercept2) {
      intercept2 = false;
      entered2();
      await gate2P;
    }
    return origAssertRemovable(tid, sid, opts);
  });
  const approveComboP = rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: comboProp.gateSeq, decision: 'approve' });
  await entered2P;
  await k.orchestrator.handleMcpTool(lead1, 'switch_model', { seatHandle: '写岗乙', backend: 'claude-code', modelId: 'sonnet-4' });
  release2();
  const comboRes = await approveComboP;
  assert.equal(comboRes.status, 'superseded');
  assert.match(comboRes.reason ?? '', /模型已变化/);
  assert.equal(k.store.tasks.getSeat(t1.task.id, devA!.id)?.lifecycle, 'active');
  assert.equal(k.store.tasks.getSeat(t1.task.id, devB!.id)?.model.modelId, 'sonnet-4');

  // ---- Blocker 5: new sibling task created between proposal and approval invalidates old dismiss card ----
  const dismissBProp = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '解雇写岗乙', changes: [{ seat: '写岗乙', dismiss: { discardUnmergedWork: true } }],
  }) as { gateSeq: BoardSeq };
  const t2 = await k.orchestrator.createTask({ title: '后建任务', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const copyBInT2 = k.store.tasks.seatByHandle(t2.task.id, '写岗乙')!;
  assert.ok(copyBInT2);
  const staleByNewTask = await rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: dismissBProp.gateSeq, decision: 'approve' });
  assert.equal(staleByNewTask.status, 'superseded');
  assert.match(staleByNewTask.reason ?? '', /跨任务副本集合/);
  assert.equal(k.store.tasks.getSeat(t2.task.id, copyBInT2.id)?.lifecycle, 'active');

  // ---- Blocker 6: patch.checks binds stable SeatId and fingerprints target (rename + rehire same handle -> superseded) ----
  const tChat = await k.orchestrator.createTask({ title: '纯对话任务', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
  const leadChat = { taskId: tChat.task.id, seatId: tChat.task.leadSeatId, role: 'lead' as const };
  const [revChat, targetOrig] = await hireSeats(k.orchestrator, tChat.task.id, tChat.task.leadSeatId, [
    { handle: '对话审查', access: 'read', backend: 'antigravity', modelId: 'gemini-4' },
    { handle: '目标甲', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const checkProp = await k.orchestrator.handleMcpTool(leadChat, 'revise_roster', {
    rationale: '设置默认审查关系', changes: [{ seat: '对话审查', patch: { checks: [targetOrig!.id] } }],
  }) as { gateSeq: BoardSeq };
  await k.orchestrator.renameSeat(tChat.task.id, targetOrig!.id, '目标甲改名');
  const [targetImpostor] = await hireSeats(k.orchestrator, tChat.task.id, tChat.task.leadSeatId, [
    { handle: '目标甲', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const checkRes = await rpc.call('seat/decideRosterChange', { taskId: tChat.task.id, gateSeq: checkProp.gateSeq, decision: 'approve' });
  assert.equal(checkRes.status, 'superseded');
  assert.equal(k.store.tasks.getSeat(tChat.task.id, revChat!.id)!.checks.includes(targetImpostor!.id), false);

  // ---- Blocker 7: patching forbidden from a diverged non-idle copy must NOT clobber updated workspace responsibility ----
  const lead2 = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };
  // Make t2's copy of 写岗甲 participate so it won't be hot-updated when t1 updates responsibility
  const copyAInT2 = k.store.tasks.seatByHandle(t2.task.id, '写岗甲')!;
  await k.orchestrator.handleMcpTool({ taskId: t2.task.id, seatId: copyAInT2.id, role: 'member' }, 'board_post', { text: '在任务2工作过', silent: true });
  const revResp = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '更新全局职责', changes: [{ seat: '写岗甲', patch: { charter: { responsibility: '全局新职责' } } }],
  }) as { gateSeq: BoardSeq };
  await rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: revResp.gateSeq, decision: 'approve' });
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '写岗甲')?.charter.responsibility, '全局新职责');
  assert.notEqual(k.store.tasks.getSeat(t2.task.id, copyAInT2.id)?.charter.responsibility, '全局新职责');
  // Now from t2 patch ONLY forbidden -> workspace_members MUST keep '全局新职责'!
  const revForb = await k.orchestrator.handleMcpTool(lead2, 'revise_roster', {
    rationale: '补充禁改目录', changes: [{ seat: '写岗甲', patch: { charter: { forbidden: ['apps/desktop/**'] } } }],
  }) as { gateSeq: BoardSeq };
  await rpc.call('seat/decideRosterChange', { taskId: t2.task.id, gateSeq: revForb.gateSeq, decision: 'approve' });
  const wmAfterForb = k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '写岗甲')!;
  assert.equal(wmAfterForb.charter.responsibility, '全局新职责');
  assert.deepEqual(wmAfterForb.charter.forbidden, ['apps/desktop/**']);

  // ---- Blocker 8: cross-task merge check transfer must NOT bind to a same-named ephemeral seat in sibling task ----
  // 1) Hire ephemeral '同目标' in t2 FIRST
  const ephTargetProp = k.orchestrator.proposeStaffing(t2.task.id, t2.task.leadSeatId, '招临时目标', [{
    handle: '同目标', ephemeral: true, access: 'read', permission: 'read_only',
    model: { backend: 'codex', modelId: 'gpt-5', effort: null },
    charter: { responsibility: '临时目标', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    checks: [], candidateId: null,
  }]);
  await k.orchestrator.decideStaffing({ taskId: t2.task.id, proposalSeq: ephTargetProp.proposalSeq, decision: 'approve' });
  const ephTargetT2 = k.store.tasks.seatByHandle(t2.task.id, '同目标')!;
  assert.equal(ephTargetT2.ephemeral, true);
  // 2) Hire permanent '同目标' and permanent '合并源' in t1 -> '合并源' propagates to t2, '同目标' does not overwrite t2's ephemeral seat
  await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '同目标', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '合并源', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const srcInT2 = k.store.tasks.seatByHandle(t2.task.id, '合并源')!;
  k.store.tasks.setChecks(t2.task.id, srcInT2.id, [copyAInT2.id]);
  // 3) Merge '合并源' into permanent '同目标' from t1 -> t2's ephemeral '同目标' MUST NOT inherit srcInT2's checks!
  const mergeProp = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '合并源到常驻同目标', changes: [{ seat: '合并源', dismiss: { mergeInto: '同目标' } }],
  }) as { gateSeq: BoardSeq };
  await rpc.call('seat/decideRosterChange', { taskId: t1.task.id, gateSeq: mergeProp.gateSeq, decision: 'approve' });
  assert.deepEqual(k.store.tasks.getSeat(t2.task.id, ephTargetT2.id)?.checks, []);

  // Also verify invalid effort is rejected by revise_roster
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
      rationale: '非法effort', changes: [{ seat: '同目标', patch: { model: { backend: 'codex', modelId: 'gpt-5', effort: 'turbo_invalid' } } }],
    }),
    /无效的推理档位/,
  );
});

test('R2 review blockers: atomic session invalidation & gating on revise, persisted retryable worktree cleanup on startup/archive, and batch staffing ephemeral checks isolation', async (t) => {
  // ---- Blocker 1: revising B + dismissing A in one batch invalidates B's old session at commit point & gates B until old session closes ----
  {
    const env = makeEnv();
    t.after(env.cleanup);
    const created = await env.orch.createTask({ title: '会话切换竞态', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const tid = created.task.id;
    const leadCaller = { taskId: tid, seatId: created.task.leadSeatId, role: 'lead' as const };
    const hireProp = env.orch.proposeStaffing(tid, created.task.leadSeatId, '招A和B', [
      {
        handle: '待退场A', access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '待退场', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
      {
        handle: '修订成员B', access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '旧职责', deliverables: [], ownedPaths: [], forbidden: ['old/forbidden/**'], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
    ]);
    await env.orch.decideStaffing({ taskId: tid, proposalSeq: hireProp.proposalSeq, decision: 'approve' });
    const seatA = env.store.tasks.seatByHandle(tid, '待退场A')!;
    const seatB = env.store.tasks.seatByHandle(tid, '修订成员B')!;

    // Give B an active idle session first
    await env.orch.handleMcpTool(leadCaller, 'board_post', { text: '先热身建立旧会话', to: ['修订成员B'] });
    await until(() => (env.codex.sent.length === 1 ? true : null), 'first turn sent to B');
    const oldSessionId = env.codex.sent[0]!.handle.sessionId;
    const oldOpened = env.codex.opened.find((o) => o.handle.sessionId === oldSessionId)!;
    assert.match(oldOpened.opts.systemAppend ?? '', /旧职责/);
    env.codex.finish(env.codex.sent[0]!.handle);
    await until(() => (env.store.tasks.getSeat(tid, seatB.id)?.runtime === 'idle' ? true : null), 'B idle after first turn');
    assert.equal(env.store.tasks.getSeat(tid, seatB.id)?.currentSessionId, oldSessionId);

    // Propose batch: dismiss A + revise B's responsibility & forbidden
    const prop = await env.orch.handleMcpTool(leadCaller, 'revise_roster', {
      rationale: '退场A并收紧B职责禁区',
      changes: [
        { seat: '待退场A', dismiss: {} },
        { seat: '修订成员B', patch: { charter: { responsibility: '全新安全职责', forbidden: ['secret/dir/**'] } } },
      ],
    }) as { gateSeq: BoardSeq };

    // Pause closeTerminals(A) AND also pause codex.close(oldSessionId) first to test BOTH gating windows!
    const rosterSvc = (env.orch as unknown as {
      rosterService: { deps: { closeTerminals: (t: TaskId, s?: SeatId) => Promise<void> } };
    }).rosterService;
    let enteredCloseTermA!: () => void;
    const closeTermAEntered = new Promise<void>((r) => { enteredCloseTermA = r; });
    let releaseCloseTermA!: () => void;
    const closeTermAGate = new Promise<void>((r) => { releaseCloseTermA = r; });
    const origCloseTerm = rosterSvc.deps.closeTerminals;
    rosterSvc.deps.closeTerminals = async (taskIdArg, seatIdArg) => {
      if (seatIdArg === seatA.id) {
        enteredCloseTermA();
        await closeTermAGate;
      }
      return origCloseTerm(taskIdArg, seatIdArg);
    };

    let enteredCloseOldB!: () => void;
    const closeOldBEntered = new Promise<void>((r) => { enteredCloseOldB = r; });
    let releaseCloseOldB!: () => void;
    const closeOldBGate = new Promise<void>((r) => { releaseCloseOldB = r; });
    const origCodexClose = env.codex.close.bind(env.codex);
    env.codex.close = async (handle) => {
      if (handle.sessionId === oldSessionId) {
        enteredCloseOldB();
        await closeOldBGate;
      }
      return origCodexClose(handle);
    };

    const approveP = env.orch.decideRosterChange({ taskId: tid, gateSeq: prop.gateSeq, decision: 'approve' });
    await closeOldBEntered;

    // 1) At commit point (while oldSessionId is still closing): DB already committed new charter & currentSessionId=null, and B is gated!
    assert.equal(env.store.tasks.getSeat(tid, seatB.id)?.currentSessionId, null);
    assert.equal(env.store.tasks.getSeat(tid, seatB.id)?.charter.responsibility, '全新安全职责');
    const postDuringClose = await env.orch.handleMcpTool(leadCaller, 'board_post', { text: '会话切换中投递给B', to: ['修订成员B'] }) as { seq: BoardSeq };
    await new Promise((r) => setTimeout(r, 25));
    // Must NOT have sent to oldSessionId or started a turn before oldSessionId finished closing!
    assert.equal(env.codex.sent.length, 1);

    // 2) Finish closing oldSessionId -> now closeTerminals(A) pauses; B MUST wake on a brand-new session with NEW systemPrompt!
    releaseCloseOldB();
    await closeTermAEntered;
    await until(() => (env.codex.sent.length === 2 ? true : null), 'second turn sent to B on new session');
    const secondTurn = env.codex.sent[1]!;
    assert.notEqual(secondTurn.handle.sessionId, oldSessionId);
    const newOpened = env.codex.opened.find((o) => o.handle.sessionId === secondTurn.handle.sessionId)!;
    assert.match(newOpened.opts.systemAppend ?? '', /全新安全职责/);
    assert.match(newOpened.opts.systemAppend ?? '', /secret\/dir\/\*\*/);

    // 3) Resume closeTerminals(A) -> MUST NOT interrupt B's running turn or turn delivery into unknown_outcome!
    releaseCloseTermA();
    await approveP;
    assert.equal(env.codex.interrupts.length, 0);
    env.codex.finish(secondTurn.handle);
    await until(() => (env.store.tasks.getSeat(tid, seatB.id)?.runtime === 'idle' ? true : null), 'B idle after second turn');
    const delivery = env.store.board.deliveriesFor(tid, seatB.id, ['pending', 'delivered', 'consumed', 'failed', 'unknown_outcome'])
      .find((d) => d.seq === postDuringClose.seq);
    assert.equal(delivery?.state, 'consumed');
  }

  // ---- Blocker 2: persisted retryable worktree cleanup (preserving discardUnmergedWork=true) on reconcileOnStartup & archiveTask ----
  {
    const { repo, wtRoot, cleanup } = mkRepo('swarmide-r2-wt-retry-');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-r2-wt-data-'));
    const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters: makeFakeAdapters() });
    t.after(async () => { await k.close(); cleanup(); fs.rmSync(dataDir, { recursive: true, force: true }); });
    const rpc = new RpcDispatcher(k.orchestrator);
    const task = await k.orchestrator.createTask({ title: '工作树可重试清理', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const tid = task.task.id;
    const leadCaller = { taskId: tid, seatId: task.task.leadSeatId, role: 'lead' as const };
    await hireSeats(k.orchestrator, tid, task.task.leadSeatId, [
      { handle: '退场重启A', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '退场归档B', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const seatA = k.store.tasks.seatByHandle(tid, '退场重启A')!;
    const seatB = k.store.tasks.seatByHandle(tid, '退场归档B')!;
    const wtA = k.store.runtime.worktree(tid, seatA.id)!;
    const wtB = k.store.runtime.worktree(tid, seatB.id)!;
    // Put unmerged dirty files in both worktrees so discardUnmergedWork=true is strictly required!
    fs.writeFileSync(path.join(wtA.path, 'dirty-a.txt'), 'unmerged-a\n');
    fs.writeFileSync(path.join(wtB.path, 'dirty-b.txt'), 'unmerged-b\n');

    // Inject transient I/O failure on removeSeatWorktree for seatA and seatB once each
    const origRemove = k.worktrees.removeSeatWorktree.bind(k.worktrees);
    const failOnce = new Set<SeatId>([seatA.id, seatB.id]);
    let removeAttemptsA = 0;
    let removeAttemptsB = 0;
    k.worktrees.removeSeatWorktree = async (taskIdArg: TaskId, seatIdArg: SeatId, opts: { discardUnmergedWork: boolean }) => {
      if (seatIdArg === seatA.id) removeAttemptsA++;
      if (seatIdArg === seatB.id) removeAttemptsB++;
      if (failOnce.has(seatIdArg)) {
        failOnce.delete(seatIdArg);
        throw new Error('simulated transient EBUSY during worktree remove');
      }
      return origRemove(taskIdArg, seatIdArg, opts);
    };

    const propA = await k.orchestrator.handleMcpTool(leadCaller, 'revise_roster', {
      rationale: '强制丢弃未合入工作树A', changes: [{ seat: '退场重启A', dismiss: { discardUnmergedWork: true } }],
    }) as { gateSeq: BoardSeq };
    const resA = await rpc.call('seat/decideRosterChange', { taskId: tid, gateSeq: propA.gateSeq, decision: 'approve' });
    assert.equal(resA.status, 'approved');
    assert.equal(removeAttemptsA, 1);
    assert.equal(k.store.tasks.getSeat(tid, seatA.id)?.lifecycle, 'dismissed');
    assert.equal(k.store.runtime.worktree(tid, seatA.id)?.state, 'ready');
    const pendingAfterFail = k.store.runtime.listPendingWorktreeCleanups(tid);
    assert.equal(pendingAfterFail.length, 1);
    assert.equal(pendingAfterFail[0]!.worktreePath, wtA.path);
    assert.equal(pendingAfterFail[0]!.discardUnmergedWork, true);
    assert.match(pendingAfterFail[0]!.lastError ?? '', /EBUSY/);

    // Reconcile on startup retries persisted cleanup with original discardUnmergedWork=true!
    await k.orchestrator.reconcileOnStartup();
    assert.equal(removeAttemptsA, 2);
    assert.equal(k.store.runtime.worktreeByPath(wtA.path)?.state, 'removed');
    assert.equal(fs.existsSync(wtA.path), false);
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 0);

    // Now test archiveTask path with seatB (discardUnmergedWork=true + unmerged dirty file!)
    const propB = await k.orchestrator.handleMcpTool(leadCaller, 'revise_roster', {
      rationale: '强制丢弃未合入工作树B', changes: [{ seat: '退场归档B', dismiss: { discardUnmergedWork: true } }],
    }) as { gateSeq: BoardSeq };
    await rpc.call('seat/decideRosterChange', { taskId: tid, gateSeq: propB.gateSeq, decision: 'approve' });
    assert.equal(removeAttemptsB, 1);
    assert.equal(k.store.runtime.worktree(tid, seatB.id)?.state, 'ready');
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 1);

    // archiveTask must retry seatB's persisted discardUnmergedWork=true BEFORE conservative cleanupTask!
    await k.orchestrator.archiveTask(tid);
    assert.equal(removeAttemptsB, 2);
    assert.equal(k.store.runtime.worktreeByPath(wtB.path)?.state, 'removed');
    assert.equal(fs.existsSync(wtB.path), false);
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 0);
  }

  // ---- Blocker 3: batch staffing must NOT persist ephemeral check targets into workspace_members.checks_json ----
  {
    const { repo, wtRoot, cleanup } = mkRepo('swarmide-r2-eph-checks-');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-r2-eph-data-'));
    const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters: makeFakeAdapters() });
    t.after(async () => { await k.close(); cleanup(); fs.rmSync(dataDir, { recursive: true, force: true }); });
    const taskA = await k.orchestrator.createTask({ title: '任务A批量招聘', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const taskB = await k.orchestrator.createTask({ title: '任务B独立常驻', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });

    // Task A batch-hires ephemeral T + permanent P + permanent C (checks: ['T', 'P'])
    const propA = k.orchestrator.proposeStaffing(taskA.task.id, taskA.task.leadSeatId, '批量招临时T与常驻P和C', [
      {
        handle: 'T', ephemeral: true, access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '临时T', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
      {
        handle: 'P', ephemeral: false, access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '常驻P', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [], candidateId: null,
      },
      {
        handle: 'C', ephemeral: false, access: 'read', permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '常驻审查C', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: ['T', 'P'], candidateId: null,
      },
    ]);
    await k.orchestrator.decideStaffing({ taskId: taskA.task.id, proposalSeq: propA.proposalSeq, decision: 'approve' });

    // In Task A, task-local C -> ephemeral T AND C -> permanent P both exist
    const tInA = k.store.tasks.seatByHandle(taskA.task.id, 'T')!;
    const pInA = k.store.tasks.seatByHandle(taskA.task.id, 'P')!;
    const cInA = k.store.tasks.seatByHandle(taskA.task.id, 'C')!;
    assert.equal(tInA.ephemeral, true);
    assert.ok(cInA.checks.includes(tInA.id));
    assert.ok(cInA.checks.includes(pInA.id));

    // Raw workspace_members.checks_json for C MUST contain ONLY ['P'], NEVER 'T'!
    const rawChecksRow = databaseForTest(k.store).get('SELECT checks_json FROM members WHERE id = ?', k.store.tasks.workspaceMembers(repo).find((member) => member.handle === 'C')?.id);
    assert.deepEqual(JSON.parse(String(rawChecksRow?.checks_json ?? '[]')), ['P']);

    // Task B independently hires permanent T
    await hireSeats(k.orchestrator, taskB.task.id, taskB.task.leadSeatId, [
      { handle: 'T', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);

    // New Task D inherits C, P, permanent T -> C MUST check ONLY P, NEVER resurrect C -> permanent T!
    const taskD = await k.orchestrator.createTask({ title: '任务D继承检查', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const tInD = k.store.tasks.seatByHandle(taskD.task.id, 'T')!;
    const pInD = k.store.tasks.seatByHandle(taskD.task.id, 'P')!;
    const cInD = k.store.tasks.seatByHandle(taskD.task.id, 'C')!;
    assert.equal(cInD.checks.includes(pInD.id), true);
    assert.equal(cInD.checks.includes(tInD.id), false);
  }
});

test('revise_roster summary shows model effort (with 默认 for null) and workspace-default-only diffs', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-roster-summary-');
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(async () => { await k.close(); cleanup(); });

  const t1 = await k.orchestrator.createTask({
    title: '任务1', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access',
  });
  const t2 = await k.orchestrator.createTask({
    title: '任务2', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access',
  });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const lead2 = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };

  // Hire permanent member with null effort -> then revise to high, then to medium, then back to null
  const hire = k.orchestrator.proposeStaffing(t1.task.id, t1.task.leadSeatId, '招审查', [{
    handle: '内核审查', access: 'read', permission: 'read_only',
    model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null },
    charter: { responsibility: '初版审查职责', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    checks: [], candidateId: null,
  }]);
  await k.orchestrator.decideStaffing({ taskId: t1.task.id, proposalSeq: hire.proposalSeq, decision: 'approve' });
  const hireWrite = k.orchestrator.proposeStaffing(t1.task.id, t1.task.leadSeatId, '招开发', [{
    handle: '写手', access: 'write', permission: 'ask',
    model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high' },
    charter: { responsibility: '初版开发职责', deliverables: [], ownedPaths: ['src/'], forbidden: [], autoApproveCommands: [] },
    checks: [], candidateId: null,
  }]);
  await k.orchestrator.decideStaffing({ taskId: t1.task.id, proposalSeq: hireWrite.proposalSeq, decision: 'approve' });

  // 1. Effort-only changes: null (默认) -> high -> medium -> null (默认)
  const r1 = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '默认切高档',
    changes: [{ seat: '内核审查', patch: { model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high' } } }],
  }) as { applied: Array<{ summary: string[] }>; auditSeq: BoardSeq };
  assert.deepEqual(r1.applied[0]!.summary, ['模型：codex/gpt-6.2-sol（默认） → codex/gpt-6.2-sol（high）']);

  const r2 = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '高档降中档',
    changes: [{ seat: '内核审查', patch: { model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'medium' } } }],
  }) as { applied: Array<{ summary: string[] }>; auditSeq: BoardSeq };
  assert.deepEqual(r2.applied[0]!.summary, ['模型：codex/gpt-6.2-sol（high） → codex/gpt-6.2-sol（medium）']);
  const audit2 = k.store.board.getEvent(t1.task.id, r2.auditSeq)!;
  assert.match(audit2.body, /codex\/gpt-6\.2-sol（high） → codex\/gpt-6\.2-sol（medium）/);

  // 2. Task seat ALREADY switched to high via switch_model while workspace default is medium;
  // revise_roster back to high must report workspace default change instead of "配置无实质变更"!
  await k.orchestrator.handleMcpTool(lead1, 'switch_model', {
    seatHandle: '内核审查', backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high',
  });
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '内核审查')?.model.effort, 'medium');

  const r3 = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '同步工作区默认到高档',
    changes: [{ seat: '内核审查', patch: { model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'high' } } }],
  }) as { applied: Array<{ summary: string[] }>; auditSeq: BoardSeq };
  assert.deepEqual(r3.applied[0]!.summary, ['工作区默认模型：codex/gpt-6.2-sol（medium） → codex/gpt-6.2-sol（high）']);
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '内核审查')?.model.effort, 'high');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '内核审查')?.model.effort, 'high');

  // 3. Diverged seat AND diverged workspace default both change to a new target (e.g., task=low, wm=high -> target=null/默认)
  await k.orchestrator.handleMcpTool(lead1, 'switch_model', {
    seatHandle: '内核审查', backend: 'codex', modelId: 'gpt-6.2-sol', effort: 'low',
  });
  const r4 = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '恢复默认档位',
    changes: [{ seat: '内核审查', patch: { model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null } } }],
  }) as { applied: Array<{ summary: string[] }> };
  assert.deepEqual(r4.applied[0]!.summary, [
    '模型：codex/gpt-6.2-sol（low） → codex/gpt-6.2-sol（默认）',
    '工作区默认模型：codex/gpt-6.2-sol（high） → codex/gpt-6.2-sol（默认）',
  ]);

  // 4. Re-submitting identical model when BOTH task seat and workspace default already match still says 配置无实质变更
  const rNoop = await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '重复相同配置',
    changes: [{ seat: '内核审查', patch: { model: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null } } }],
  }) as { applied: Array<{ summary: string[] }> };
  assert.deepEqual(rNoop.applied[0]!.summary, ['配置无实质变更']);

  // 5. Same workspace-default-only diff works for permission & responsibility (e.g. non-idle task copy diverged from workspace)
  const writerT2 = k.store.tasks.seatByHandle(t2.task.id, '写手')!;
  await k.orchestrator.handleMcpTool({ taskId: t2.task.id, seatId: writerT2.id, role: 'member' }, 'board_post', {
    text: '让写手在任务2标记为已参与（不随任务1热改）', silent: true,
  });
  // Update workspace default in Task 1 -> Task 2 copy keeps 'ask' & '初版开发职责'
  await k.orchestrator.handleMcpTool(lead1, 'revise_roster', {
    rationale: '在任务1修改默认权限和职责',
    changes: [{ seat: '写手', patch: { permission: 'auto_edit', charter: { responsibility: '任务1新职责' } } }],
  });
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '写手')?.permission, 'ask');
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '写手')?.charter.responsibility, '初版开发职责');

  // From Task 2, revise back to Task 2's own values -> Task 2 seat unchanged, workspace default updated!
  const r5 = await k.orchestrator.handleMcpTool(lead2, 'revise_roster', {
    rationale: '将工作区写手默认值调回任务2配置',
    changes: [{ seat: '写手', patch: { permission: 'ask', charter: { responsibility: '初版开发职责' } } }],
  }) as { applied: Array<{ summary: string[] }> };
  assert.deepEqual(r5.applied[0]!.summary, [
    '工作区默认职责：任务1新职责 → 初版开发职责',
    '工作区默认权限：auto_edit → ask',
  ]);
  const wmWriter = k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '写手')!;
  assert.equal(wmWriter.permission, 'ask');
  assert.equal(wmWriter.charter.responsibility, '初版开发职责');
});
