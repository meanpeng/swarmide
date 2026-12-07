import { formatCommitRef, type Assignment, type BoardRecord, type DeliveryPreflightResult, type Seat, type SeatId, type Task, type TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import type { OrchestratorContext } from './context';
import { CHECK_TIMEOUT_MS, reviewCheckCommand, runReviewCheck } from './review-check-runner';
import { readCheckManifest, REVIEW_CHECK_STATUS_LABEL } from './review-checks';

export const PREFLIGHT_RUNNING_NOTE = '内核正在后台运行提审检查：通过后直接发给审查人，未通过会把结果发回给你。等待期间不要重复提交。';
const PREFLIGHT_BUSY = '上一次提审的检查还在运行，结果出来前不要重复提交';

function scriptDefinitions(manifest: Record<string, unknown> | undefined): Record<string, unknown> {
  const scripts = manifest?.scripts;
  return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts as Record<string, unknown> : {};
}

export async function checkDelivery(
  ctx: OrchestratorContext, task: Task, seatId: SeatId, sha: string, cancel?: AbortSignal,
): Promise<DeliveryPreflightResult[]> {
  const scripts = task.contract?.deliveryChecks;
  if (!scripts?.length) return [];
  const tree = ctx.store.runtime.worktree(task.id, seatId);
  if (!tree) return [];
  const baseSha = task.baseSha ?? tree.baseSha;
  const integration = ctx.store.runtime.worktree(task.id, null);
  const depSources = [tree.repoRoot, tree.path, ...(integration ? [integration.path] : [])];
  const deadline = AbortSignal.timeout(CHECK_TIMEOUT_MS);
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
  const [base, candidate] = await Promise.all([
    baseSha ? readCheckManifest(tree.repoRoot, baseSha, 'package.json') : undefined,
    readCheckManifest(tree.repoRoot, sha, 'package.json'),
  ]);
  const baselineScripts = scriptDefinitions(base);
  const candidateScripts = scriptDefinitions(candidate);
  const results: DeliveryPreflightResult[] = [];
  for (const script of scripts) {
    const command = reviewCheckCommand(script, {});
    if (signal.aborted) {
      results.push({ command, status: 'timed_out', exitCode: null, output: '提审检查已到时间上限。' });
      continue;
    }
    if (typeof baselineScripts[script] !== 'string') {
      results.push({ command, status: 'unavailable', exitCode: null, output: `仓库基线的 package.json 没有 ${script} 脚本，无法按约定检查。` });
      continue;
    }
    if ([script, `pre${script}`, `post${script}`].some((name) => baselineScripts[name] !== candidateScripts[name])) {
      results.push({ command, status: 'unavailable', exitCode: null, output: '候选提交改写了检查入口，内核不运行改写后的检查。' });
      continue;
    }
    const result = await runReviewCheck(tree.repoRoot, sha, script, signal,
      (source, target) => ctx.worktrees.cloneDependencies(source, target), { depSources });
    const status = signal.aborted ? 'timed_out' : result.sandboxLimited ? 'unavailable' : result.status;
    results.push({ command, status, exitCode: result.exitCode,
      ...(status !== 'passed' && result.output ? { output: result.output.slice(-600) } : {}),
    });
    if (status === 'failed') break;
  }
  return results;
}

/** What a background check needs to judge whether its result still applies. */
export interface PreflightSubmission {
  task: Task;
  authorSeat: Seat;
  existing: Assignment | null;
  deliverySha: string;
}

interface ActivePreflight { taskId: TaskId; abort: AbortController; done: Promise<void> }

const slot = (taskId: TaskId, seatId: SeatId) => `${taskId}:${seatId}`;

/**
 * Kernel-run delivery checks for in-flight submissions. They run in the background so `submit_for_review`
 * returns before engine tool-call timeouts, and they are cancelled with the task or the kernel.
 */
export class DeliveryPreflights {
  private readonly active = new Map<string, ActivePreflight>();

  assertIdle(taskId: TaskId, seatId: SeatId): void {
    if (this.active.has(slot(taskId, seatId))) throw new KernelError('conflict', PREFLIGHT_BUSY);
  }

  hasRunning(taskId: TaskId): boolean {
    return [...this.active.values()].some((check) => check.taskId === taskId);
  }

  start(taskId: TaskId, seatId: SeatId, job: (signal: AbortSignal) => Promise<void>): void {
    const key = slot(taskId, seatId);
    const abort = new AbortController();
    const entry: ActivePreflight = { taskId, abort, done: Promise.resolve() };
    this.active.set(key, entry);
    entry.done = job(abort.signal)
      .catch((error: unknown) => { console.error('提审检查结果记录失败', error); })
      .finally(() => { if (this.active.get(key) === entry) this.active.delete(key); });
  }

  /** Frees the author's slot once the result is being recorded, so a queued resubmission is accepted. */
  release(taskId: TaskId, seatId: SeatId): void {
    this.active.delete(slot(taskId, seatId));
  }

  async cancel(taskId?: TaskId): Promise<void> {
    const checks = [...this.active].filter(([, check]) => !taskId || check.taskId === taskId);
    for (const [key, check] of checks) {
      check.abort.abort();
      this.active.delete(key);
    }
    await Promise.allSettled(checks.map(([, check]) => check.done));
  }
}

const isOpen = (ctx: OrchestratorContext, { task, authorSeat }: PreflightSubmission): boolean => {
  const latest = ctx.store.tasks.getTask(task.id);
  return !ctx.isClosed() && !!latest && latest.status !== 'archived' && latest.status !== 'completed'
    && ctx.store.tasks.getSeat(task.id, authorSeat.id)?.lifecycle === 'active';
};

/** True when the candidate, its assignment or the configured checks changed while the checks ran. */
export async function isPreflightStale(ctx: OrchestratorContext, sub: PreflightSubmission): Promise<boolean> {
  const { store } = ctx;
  const { task, authorSeat, existing, deliverySha } = sub;
  if (!isOpen(ctx, sub)) return true;
  if (JSON.stringify(store.tasks.getTask(task.id)?.contract?.deliveryChecks) !== JSON.stringify(task.contract?.deliveryChecks)) return true;
  if (existing) {
    const cur = store.workflow.getAssignment(task.id, existing.id);
    if (!cur || cur.state !== existing.state || cur.reviewRound !== existing.reviewRound || cur.deliverySha !== existing.deliverySha) return true;
  }
  const current = await ctx.worktrees.inspectSeatDelivery(task.id, authorSeat.id).catch(() => null);
  return current?.sha !== deliverySha;
}

/** Hands checks that did not clear the candidate back to its author. Nothing is sent to reviewers. */
export function returnPreflight(
  ctx: OrchestratorContext, sub: PreflightSubmission, preflight: DeliveryPreflightResult[], reason: 'failed' | 'stale',
): BoardRecord | null {
  if (!isOpen(ctx, sub)) return null;
  const { store } = ctx;
  const { task, authorSeat, existing, deliverySha } = sub;
  const ref = formatCommitRef(deliverySha);
  const head = reason === 'failed'
    ? `@${authorSeat.handle} 的候选提交 ${ref} 未通过提审检查，没有发给审查人。修复后请重新提审。`
    : `@${authorSeat.handle} 的候选提交 ${ref} 在检查期间有变化（提交、派活、审查人或检查约定），本次检查作废，请确认后重新提审。`;
  const detail = preflight.map(({ command, status, exitCode, output }) =>
    `- ${command}：${REVIEW_CHECK_STATUS_LABEL[status]}${exitCode === null ? '' : `，退出码 ${exitCode}`}${output ? `\n${output}` : ''}`).join('\n');
  return store.tx(() => {
    const event = store.board.appendEvent({
      taskId: task.id, kind: 'handoff', from: { kind: 'kernel' }, createdAt: ctx.now(),
      body: detail ? `${head}\n${detail}` : head,
      payload: { type: 'delivery_preflight_failed', assignmentId: existing?.id ?? null, deliverySha, authorSeatId: authorSeat.id, reason, preflight },
    });
    store.board.insertDelivery(task.id, event.seq, authorSeat.id, 'handoff');
    store.tasks.updateTaskExt(task.id, { stallStage: 0 });
    return store.board.getEvent(task.id, event.seq)!;
  });
}
