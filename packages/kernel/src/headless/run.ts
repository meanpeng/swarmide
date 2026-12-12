import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONTRACT_VERSION,
  type AssignmentState,
  type BackendKind,
  type BoardEvent,
  type CommandName,
  type CommandParams,
  type CommandResult,
  type RpcEventFrame,
  type RpcFrame,
  type RpcResponseFrame,
  type SeatId,
  type TaskId,
  type TaskSnapshot,
} from '@swarmide/shared';
import { createKernel, type KernelInstance } from '../kernel';
import type { AttachedConnection } from '../rpc/dispatcher';
import type { RunOptions } from './args';

export type RunOutcome = 'completed' | 'failed' | 'needs_user' | 'timeout' | 'interrupted';
export const EXIT_CODES: Readonly<Record<RunOutcome, number>> = { completed: 0, failed: 1, needs_user: 2, timeout: 3, interrupted: 130 };

const POLL_MS = 1000;
/** Consecutive idle polls required before a run counts as settled (deliveries can land between polls). */
const SETTLE_POLLS = 5;
const OPEN_ASSIGNMENT_STATES: ReadonlySet<AssignmentState> = new Set([
  'working',
  'verifying',
  'in_review',
  'changes_requested',
  'arbitrating',
]);

export type Verdict = { state: 'busy' | 'idle' } | { state: 'failed' | 'needs_user'; reason: string };

/**
 * Judges a task snapshot by state only (Plan C §2): runtimes, active turns, queue, attention and turn stop reasons.
 * Never reads message bodies.
 */
export function judgeSnapshot(snap: TaskSnapshot, sentAt: number): Verdict {
  const failedSeat = snap.seats.find((s) => s.lifecycle === 'active' && s.runtime === 'failed');
  if (failedSeat)
    return { state: 'failed', reason: `${failedSeat.handle} 回合失败${failedSeat.statusReason ? `：${failedSeat.statusReason}` : ''}` };
  const userTodo = snap.attention.find((a) => a.owner === 'user' && a.countsAsTodo);
  if (userTodo) return { state: 'needs_user', reason: `待用户处理：${userTodo.title}` };
  const userAssignment = snap.assignments.find((a) => a.state === 'needs_user');
  if (userAssignment) return { state: 'needs_user', reason: `派工单 ${userAssignment.id} 等待用户决定` };
  const blocked = snap.seats.some((s) => s.lifecycle === 'active' && (s.runtime === 'awaiting_approval' || s.runtime === 'quota_blocked'));
  if (blocked || snap.attention.some((a) => a.owner === 'lead')) return { state: 'busy' };
  // Open assignments keep the run alive even with no turn running: delivery checks run in the background
  // (`verifying`) and the kernel's "nobody working" reminder wakes the lead for the rest.
  const running =
    snap.activeTurns.length > 0 ||
    snap.queue.length > 0 ||
    snap.seats.some((s) => s.lifecycle === 'active' && (s.runtime === 'running' || s.runtime === 'queued')) ||
    snap.assignments.some((a) => OPEN_ASSIGNMENT_STATES.has(a.state));
  if (running) return { state: 'busy' };
  const turns = snap.turnSummaries.filter((t) => t.startedAt >= sentAt && t.endedAt !== null);
  if (turns.length === 0) return { state: 'busy' };
  const lead = snap.seats.find((s) => s.role === 'lead');
  const lastLead = turns
    .filter((t) => t.seatId === lead?.id)
    .sort((a, b) => a.startedAt - b.startedAt)
    .at(-1);
  if (lastLead && lastLead.stopReason !== 'end_turn')
    return { state: 'failed', reason: `主控回合以 ${lastLead.stopReason ?? '未知'} 结束` };
  return { state: 'idle' };
}

class InProcessClient {
  private nextId = 1;
  private readonly pending = new Map<number, (res: RpcResponseFrame) => void>();
  private readonly conn: AttachedConnection;
  readonly board = new Map<number, BoardEvent>();

  constructor(
    private readonly kernel: KernelInstance,
    private readonly onEvent: (frame: RpcEventFrame) => void,
  ) {
    this.conn = kernel.rpc.attach((frame: RpcFrame) => {
      if (frame.kind === 'res') {
        this.pending.get(frame.id)?.(frame);
        this.pending.delete(frame.id);
      } else if (frame.kind === 'evt') {
        if (frame.event === 'board/appended') {
          const { event } = (frame as RpcEventFrame<'board/appended'>).payload;
          this.board.set(event.seq, event);
        }
        this.onEvent(frame);
      }
    });
  }

  async call<M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>> {
    const id = this.nextId++;
    const res = await new Promise<RpcResponseFrame>((resolve) => {
      this.pending.set(id, resolve);
      void this.conn.handleFrame({ kind: 'req', id, method, params });
    });
    if (!res.ok) throw new Error(`${method} 失败 [${res.error.code}]: ${res.error.message}`);
    return res.result as CommandResult<M>;
  }

  pendingReviewers(taskId: TaskId, id: TaskSnapshot['assignments'][number]['id']): SeatId[] {
    const workflow = this.kernel.store.workflow;
    const assignment = workflow.getAssignment(taskId, id);
    if (!assignment || assignment.state !== 'in_review') return [];
    const voted = new Set(
      workflow
        .verdicts(taskId, id, assignment.reviewRound)
        .filter((verdict) => verdict.reviewedSha === assignment.deliverySha)
        .map((verdict) => verdict.checkerSeatId),
    );
    return assignment.checkerSeatIds.filter((checker) => !voted.has(checker));
  }

  detach(): void {
    this.conn.detach();
  }
}

const log = (msg: string) => process.stderr.write(`[swarmide-run] ${msg}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cloneProject(src: string, dest: string): void {
  const r = spawnSync('git', ['clone', '--quiet', '--no-hardlinks', src, dest], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`克隆 ${src} 失败: ${(r.stderr || r.stdout || '').trim()}`);
}

/**
 * The run's wall-clock limit, stated to the lead in the first message. Without it the lead cannot pace work against a
 * deadline it never sees and gets cut off mid-assignment.
 */
export function withTimeBudget(prompt: string, timeoutMs: number, startedAt: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  const end = new Date(startedAt + timeoutMs);
  const hhmm = `${String(end.getHours()).padStart(2, '0')}:${String(end.getMinutes()).padStart(2, '0')}`;
  return `${prompt}\n\n[运行时限] 本次为无人值守运行，限时约 ${minutes} 分钟，本机时间 ${hhmm} 截止（可用 date 查看当前时间）。到点所有进行中的回合会被中断，未完成的派活不会合入。请按时限安排工作量和派活；做不完的部分在收尾回复里说明。`;
}

export async function runHeadless(opts: RunOptions, signal: AbortSignal): Promise<RunOutcome> {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-run-'));
  const outDir = opts.out ?? runDir;
  fs.mkdirSync(outDir, { recursive: true });
  const dataDir = path.join(runDir, 'data');
  const projectDir = opts.project ? path.join(runDir, 'repo') : null;
  if (opts.project && projectDir) cloneProject(opts.project, projectDir);
  log(`运行目录 ${runDir}`);

  const eventsFile = fs.openSync(path.join(outDir, 'events.jsonl'), 'w');
  const kernel = await createKernel({ dataDir, worktreeRoot: path.join(runDir, 'worktrees') });
  const runtimes = new Map<SeatId, string>();
  const notices: string[] = [];
  const client = new InProcessClient(kernel, (frame) => {
    fs.writeSync(eventsFile, JSON.stringify(frame) + '\n');
    if (frame.event === 'seat/updated') {
      const { seat } = (frame as RpcEventFrame<'seat/updated'>).payload;
      if (runtimes.get(seat.id) !== seat.runtime) {
        runtimes.set(seat.id, seat.runtime);
        log(`${seat.handle}: ${seat.runtime}`);
      }
    } else if (frame.event === 'kernel/notice') {
      const { level, message } = (frame as RpcEventFrame<'kernel/notice'>).payload;
      notices.push(`${level}: ${message}`);
      log(`notice ${level}: ${message}`);
    }
  });

  const startedAt = Date.now();
  let outcome: RpcOutcomeState = { outcome: 'failed', reason: '未开始' };
  let taskId: TaskId | null = null;
  try {
    await client.call('kernel/hello', { uiVersion: 'swarmide-run', contractVersion: CONTRACT_VERSION });
    if (opts.hire) await restrictHiring(client, opts.hire);
    const created = await client.call('task/create', { title: 'swarmide-run', projectDir, lead: opts.lead, permission: opts.permission });
    taskId = created.task.id;
    const sentAt = Date.now();
    const sent = await client.call('composer/send', {
      taskId,
      text: withTimeBudget(opts.prompt, opts.timeoutMs, startedAt),
      mentions: [],
      focusSeatId: null,
      clientMessageId: randomUUID(),
    });
    if (!sent.ok) throw new Error(`消息被拒: ${JSON.stringify(sent.rejections)}`);
    log(`已发送，任务 ${taskId}`);
    outcome = await waitForSettle(client, taskId, sentAt, startedAt + opts.timeoutMs, signal);
  } catch (err) {
    outcome = { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) };
  }

  const report = taskId ? await buildReport(client, taskId, opts, startedAt, notices).catch((err) => ({ reportError: String(err) })) : {};
  const fullReport = { ...outcome, exitCode: EXIT_CODES[outcome.outcome], runDir, projectDir, ...report };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(fullReport, null, 2) + '\n');

  client.detach();
  kernel.rpc.stopAccepting();
  kernel.mcpServer?.stopAccepting();
  await kernel.close();
  fs.closeSync(eventsFile);
  if (!opts.keepData) fs.rmSync(dataDir, { recursive: true, force: true });
  log(`${outcome.outcome}: ${outcome.reason}`);
  log(`报告 ${path.join(outDir, 'report.json')}`);
  return outcome.outcome;
}

async function restrictHiring(client: InProcessClient, allow: NonNullable<RunOptions['hire']>): Promise<void> {
  const lists = await client.call('models/list', {});
  const disabled: Partial<Record<BackendKind, string[]>> = {};
  for (const list of lists) {
    const off = list.models.map((m) => m.modelId).filter((id) => !allow.some((a) => a.backend === list.backend && a.modelId === id));
    if (off.length) disabled[list.backend] = off;
  }
  for (const a of allow) {
    if (!lists.some((l) => l.backend === a.backend && l.models.some((m) => m.modelId === a.modelId)))
      throw new Error(`--hire 模型不在 ${a.backend} 的模型列表里: ${a.modelId}`);
  }
  await client.call('hiringModels/set', { disabled });
  log(`招聘仅限: ${allow.map((a) => `${a.backend}:${a.modelId}`).join(', ')}`);
}

type WaitingParty = { kind: 'user' | 'kernel' } | { kind: 'seat'; seatId: SeatId; handle: string };
interface DeadlineSnapshot {
  capturedAt: number;
  attention: { source: 'gate' | 'approval'; id: string | number; status: string; waitingFor: WaitingParty[] }[];
  assignments: { id: string; state: AssignmentState; waitingFor: WaitingParty[] }[];
}
interface RpcOutcomeState {
  outcome: RunOutcome;
  reason: string;
  deadline?: DeadlineSnapshot;
}

export function deadlineSnapshot(
  snap: TaskSnapshot,
  pendingReviewers: (id: TaskSnapshot['assignments'][number]['id']) => SeatId[],
  capturedAt: number,
): DeadlineSnapshot {
  const seats = new Map(snap.seats.map((seat) => [seat.id, seat]));
  const lead = snap.seats.find((seat) => seat.role === 'lead');
  const seatParty = (seatId: SeatId): WaitingParty => ({ kind: 'seat', seatId, handle: seats.get(seatId)?.handle ?? seatId });
  const leadParty = (): WaitingParty[] => (lead ? [seatParty(lead.id)] : []);
  return {
    capturedAt,
    attention: snap.attention.map((a) => ({
      source: a.source,
      id: a.id,
      status: a.status,
      waitingFor: a.owner === 'user' ? [{ kind: 'user' }] : leadParty(),
    })),
    assignments: snap.assignments
      .filter((a) => OPEN_ASSIGNMENT_STATES.has(a.state) || a.state === 'needs_user')
      .map((a) => {
        let waitingFor: WaitingParty[];
        switch (a.state) {
          case 'verifying':
            waitingFor = [{ kind: 'kernel' }];
            break;
          case 'in_review':
            waitingFor = pendingReviewers(a.id).map(seatParty);
            break;
          case 'arbitrating':
            waitingFor = leadParty();
            break;
          case 'needs_user':
            waitingFor = [{ kind: 'user' }];
            break;
          default:
            waitingFor = [seatParty(a.authorSeatId)];
        }
        return { id: a.id, state: a.state, waitingFor };
      }),
  };
}

async function interruptAll(client: InProcessClient, taskId: TaskId, snap?: TaskSnapshot): Promise<void> {
  snap ??= await client.call('task/get', { taskId });
  const live = new Set(snap.activeTurns.map((t) => t.seatId));
  for (const s of snap.seats) if (s.runtime === 'running' || s.runtime === 'queued') live.add(s.id);
  await Promise.allSettled([...live].map((seatId) => client.call('session/interrupt', { taskId, seatId })));
}

async function waitForSettle(
  client: InProcessClient,
  taskId: TaskId,
  sentAt: number,
  deadline: number,
  signal: AbortSignal,
): Promise<RpcOutcomeState> {
  let idle = 0;
  for (;;) {
    if (signal.aborted) {
      await interruptAll(client, taskId);
      return { outcome: 'interrupted', reason: '收到中断信号' };
    }
    const snap = await client.call('task/get', { taskId });
    if (Date.now() >= deadline) {
      const atDeadline = deadlineSnapshot(snap, (id) => client.pendingReviewers(taskId, id), Date.now());
      log(`截止时状态 ${JSON.stringify(atDeadline)}`);
      await interruptAll(client, taskId, snap);
      return { outcome: 'timeout', reason: '超时，已请求中断进行中的回合', deadline: atDeadline };
    }
    const verdict = judgeSnapshot(snap, sentAt);
    if (verdict.state === 'failed' || verdict.state === 'needs_user') return { outcome: verdict.state, reason: verdict.reason };
    idle = verdict.state === 'idle' ? idle + 1 : 0;
    if (idle >= SETTLE_POLLS) return { outcome: 'completed', reason: '所有回合已结束，无排队投递和待办' };
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

async function buildReport(client: InProcessClient, taskId: TaskId, opts: RunOptions, startedAt: number, notices: string[]) {
  const snap = await client.call('task/get', { taskId });
  const metrics = await client.call('task/metrics', { taskId }).catch(() => null);
  const handle = new Map(snap.seats.map((s) => [s.id, s.handle]));
  const lead = snap.seats.find((s) => s.role === 'lead');
  const turns = [...snap.turnSummaries].sort((a, b) => a.startedAt - b.startedAt);
  const lastLeadAnswer = turns.filter((t) => t.seatId === lead?.id && t.answerSeq !== null).at(-1)?.answerSeq;
  return {
    taskId,
    durationMs: Date.now() - startedAt,
    lead: opts.lead,
    permission: opts.permission,
    timeoutMs: opts.timeoutMs,
    hire: opts.hire,
    prompt: opts.prompt,
    answer: lastLeadAnswer != null ? (client.board.get(lastLeadAnswer)?.body ?? null) : null,
    seats: snap.seats.map((s) => ({
      handle: s.handle,
      role: s.role,
      model: s.model,
      runtime: s.runtime,
      lifecycle: s.lifecycle,
      statusReason: s.statusReason,
    })),
    turns: turns.map((t) => ({
      seat: handle.get(t.seatId) ?? t.seatId,
      stopReason: t.stopReason,
      durationMs: t.durationMs,
      tools: t.tools,
      failedTools: t.failedTools,
    })),
    assignments: snap.assignments.map((a) => ({
      id: a.id,
      title: a.title,
      state: a.state,
      author: handle.get(a.authorSeatId) ?? a.authorSeatId,
      checkers: a.checkerSeatIds.map((id) => handle.get(id) ?? id),
      reviewRound: a.reviewRound,
      totalBlockers: a.totalBlockers,
    })),
    attention: snap.attention.map((a) => ({
      source: a.source,
      id: a.id,
      status: a.status,
      owner: a.owner,
      title: a.title,
      summary: a.summary,
      countsAsTodo: a.countsAsTodo,
    })),
    metrics,
    notices,
    harnessIssues: [...client.board.values()]
      .filter((e) => (e.payload as { type?: unknown } | null)?.type === 'harness_issue')
      .map((e) => ({
        seq: e.seq,
        from: e.from.kind === 'seat' ? (handle.get(e.from.seatId) ?? e.from.seatId) : e.from.kind,
        body: e.body,
      })),
  };
}
