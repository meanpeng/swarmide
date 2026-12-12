import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Seat, SeatId, TaskId, TurnSummary } from '@swarmide/shared';
import type { OrchestratorContext } from '../src/orchestrator/context';
import type { StoredTurnMessage } from '../src/util/turn-message';
import type { ActiveTurnState } from '../src/orchestrator/ports';
import { TurnFileObserver } from '../src/orchestrator/turns/turn-files';
import { captureCheckpoint, checkpointRef } from '../src/worktree/checkpoints';
import { memoryKernel } from './helpers/kernel';
import { flush, makeFakeAdapters } from './helpers/flow';

test('turn end persists one summary per kernel turn, pushes it, and serves steps across segments', async (t) => {
  const adapters = makeFakeAdapters(false);
  const codex = adapters.codex;
  const k = await memoryKernel(t, adapters);
  const pushed: TurnSummary[] = [];
  const off = k.orchestrator.onEvent((event, payload) => {
    if (event === 'turn/summary') pushed.push((payload as { summary: TurnSummary }).summary);
  });
  t.after(off);
  const { task } = await k.orchestrator.createTask({
    title: 'Summary',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'gpt-test', effort: null },
    permission: 'auto_edit',
  });
  k.orchestrator.sendMessage({ taskId: task.id, text: 'Read two files', mentions: [], focusSeatId: null, clientMessageId: 'sum-1' });
  await flush(30);
  const { handle } = codex.sent[0]!;
  codex.tool(handle, 'a', 'in_progress');
  codex.tool(handle, 'a', 'completed', 'ok');
  codex.tool(handle, 'b', 'in_progress');
  codex.emitNorm({
    type: 'tool_update',
    sessionId: handle.sessionId,
    turnId: codex.sent[0]!.turnId,
    backend: 'codex',
    at: codex.clock,
    toolCallId: 'b',
    status: 'failed',
    error: 'boom',
  });
  codex.text(handle, 'Done reading.');
  codex.finish(handle);
  await flush(30);

  const events = k.store.board.page(task.id, undefined, 50);
  const final = events.find((e) => e.kind === 'agent_message' && (e.payload as StoredTurnMessage | null)?.turnEnd);
  assert.ok(final?.kernelTurnId);
  const summary = k.store.turnSummaries.get(task.id, final.kernelTurnId);
  assert.ok(summary, 'summary row written in the turn-end transaction');
  assert.deepEqual(summary.tools, { read: 2 });
  assert.equal(summary.failedTools, 1);
  assert.equal(summary.stopReason, 'end_turn');
  assert.equal(summary.answerSeq, final.seq);
  assert.deepEqual(summary.triggerSeqs, [events.find((e) => e.kind === 'user_message')!.seq]);
  assert.deepEqual(summary.files, { status: 'unavailable', reason: 'non_git' }, 'pure chat tasks report files as unavailable, never as 0');

  assert.deepEqual(
    pushed.map((s) => s.kernelTurnId),
    [final.kernelTurnId],
    'pushed exactly once after commit',
  );
  assert.deepEqual(
    k.orchestrator.getTaskSnapshot(task.id).turnSummaries?.map((s) => s.kernelTurnId),
    [final.kernelTurnId],
  );
  assert.deepEqual(k.orchestrator.turnSummaries({ taskId: task.id, kernelTurnIds: [final.kernelTurnId] }).length, 1);
  assert.deepEqual(
    k.orchestrator.turnSummaries({ taskId: task.id, fromSeq: final.seq, toSeq: final.seq }).map((s) => s.kernelTurnId),
    [final.kernelTurnId],
  );
  const { steps } = k.orchestrator.turnSteps(task.id, final.kernelTurnId);
  assert.deepEqual(
    steps.filter((s) => s.kind === 'tool').map((s) => s.kind === 'tool' && s.toolCallId),
    ['a', 'b'],
  );
  assert.throws(() => k.orchestrator.turnSummaries({ taskId: task.id }), /kernelTurnIds/);
});

function gitRepo(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-turn-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'tracked.ts'), 'one\ntwo\nthree\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git };
}

test('file observer: tracked numstat between checkpoints plus untracked files created during the turn, credentials excluded', async (t) => {
  const { dir, git } = gitRepo(t);
  fs.writeFileSync(path.join(dir, 'preexisting.log'), 'was here before the turn\n');
  const taskId = 'tsk_files' as TaskId;
  const seat = { id: 'seat_w' as SeatId, taskId, role: 'member', access: 'write' } as Seat;
  const turn = {
    kernelTurnId: 'kt_files',
    taskId,
    seatId: seat.id,
    sessionId: 'ses_1',
    checkpoint: { key: 'kt_files', scope: 'seat', contextBeforeSeq: 1, before: true, after: true },
  } as unknown as ActiveTurnState;
  const ctx = {
    store: {
      tasks: { getTask: () => ({ projectDir: dir }), taskExt: () => ({ nonGit: false }) },
      runtime: { worktree: () => ({ path: dir }), getSession: () => ({ cwd: dir }) },
    },
  } as unknown as OrchestratorContext;
  const observer = new TurnFileObserver(ctx);
  const head = git('rev-parse', 'HEAD');
  await captureCheckpoint(dir, checkpointRef(taskId, seat.id, 'kt_files', 'before'), head);
  await observer.recordBaseline(turn, seat);

  fs.writeFileSync(path.join(dir, 'tracked.ts'), 'one\nTWO\nthree\nfour\n');
  fs.writeFileSync(path.join(dir, 'new-file.ts'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
  git('add', 'preexisting.log');
  await captureCheckpoint(dir, checkpointRef(taskId, seat.id, 'kt_files', 'after'), head);

  const files = await observer.observe(turn, seat);
  assert.deepEqual(files, {
    status: 'observed',
    items: [
      { path: 'tracked.ts', additions: 2, deletions: 1 },
      { path: 'new-file.ts', additions: 2, deletions: 0, untracked: true },
    ],
  });

  const next = { ...turn, kernelTurnId: 'kt_followup' };
  await captureCheckpoint(dir, checkpointRef(taskId, seat.id, next.kernelTurnId, 'before'), head);
  await observer.recordBaseline(next, seat);
  fs.appendFileSync(path.join(dir, 'new-file.ts'), 'edited in a follow-up\n');
  await captureCheckpoint(dir, checkpointRef(taskId, seat.id, next.kernelTurnId, 'after'), head);
  assert.deepEqual(await observer.observe(next, seat), { status: 'unavailable', reason: 'untracked_changed' });
});

test('file observer: lead turns in the user workdir and missing checkpoints are reported as unavailable', async () => {
  const taskId = 'tsk_lead' as TaskId;
  const lead = { id: 'seat_lead' as SeatId, taskId, role: 'lead', access: 'write' } as Seat;
  const reader = { id: 'seat_r' as SeatId, taskId, role: 'member', access: 'read' } as Seat;
  const ctx = {
    store: {
      tasks: { getTask: () => ({ projectDir: '/tmp/project' }), taskExt: () => ({ nonGit: false }) },
      runtime: { worktree: () => ({ path: '/tmp/integration' }), getSession: () => ({ cwd: '/tmp/project' }) },
    },
  } as unknown as OrchestratorContext;
  const observer = new TurnFileObserver(ctx);
  const leadTurn = {
    kernelTurnId: 'kt_l',
    taskId,
    seatId: lead.id,
    sessionId: 's',
    checkpoint: { scope: 'task', before: true, after: true },
  } as unknown as ActiveTurnState;
  assert.deepEqual(await observer.observe(leadTurn, lead), { status: 'unavailable', reason: 'user_workdir' });
  const noMarker = { kernelTurnId: 'kt_m', taskId, seatId: 'seat_w', sessionId: 's' } as unknown as ActiveTurnState;
  assert.deepEqual(await observer.observe(noMarker, { ...lead, id: 'seat_w' as SeatId, role: 'member' }), {
    status: 'unavailable',
    reason: 'no_checkpoint',
  });
  assert.deepEqual(await observer.observe(noMarker, reader), { status: 'observed', items: [] }, 'read-only members cannot change files');
});
