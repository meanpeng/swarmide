import {
  formatCommitRef,
  type Assignment,
  type BoardRecord,
  type DeliveryPreflightResult,
  type Seat,
  type SeatId,
  type Task,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import { isCheckFailure } from '../../util/check-failure';
import type { OrchestratorContext } from '../context';
import { batchCheckTimeoutMs, PER_CHECK_TIMEOUT_MS, reviewCheckCommand, runReviewCheck } from './review-check-runner';
import { gitExec } from '../../worktree/git';
import { appendArbitrationPending } from '../assignments/arbitration';

const REVIEW_CHECK_STATUS_LABEL = { passed: '通过', failed: '失败', unavailable: '未能执行', timed_out: '超时' } as const;

async function readCheckManifest(repo: string, sha: string, file: string): Promise<Record<string, unknown> | undefined> {
  const entry = await gitExec(repo, ['ls-tree', '-z', sha, '--', file]);
  if (entry.code !== 0 || !/^100(?:644|755) blob /.test(entry.stdout)) return;
  const result = await gitExec(repo, ['show', `${sha}:${file}`]);
  if (result.code !== 0) return;
  try {
    const value: unknown = JSON.parse(result.stdout);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return;
  }
}

const MAX_CHECK_FAILURES = 2;
export const PREFLIGHT_RUNNING_NOTE = `内核正在后台运行提审检查。检查通过或环境不可用时会送审。检查失败会退回，达 ${MAX_CHECK_FAILURES} 次交主控处理。等待期间不要重复提交。`;

function scriptDefinitions(manifest: Record<string, unknown> | undefined): Record<string, unknown> {
  const scripts = manifest?.scripts;
  return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? (scripts as Record<string, unknown>) : {};
}

export async function checkDelivery(
  ctx: OrchestratorContext,
  task: Task,
  seatId: SeatId | null,
  sha: string,
  cancel?: AbortSignal,
): Promise<DeliveryPreflightResult[]> {
  const scripts = task.contract?.deliveryChecks;
  if (!scripts?.length) return [];
  const tree = ctx.store.runtime.worktree(task.id, seatId);
  if (!tree)
    return scripts.map((script) => ({
      command: reviewCheckCommand(script, {}),
      status: 'unavailable',
      exitCode: null,
      output: '成员工作树已不可用。',
    }));
  const baseSha = task.baseSha ?? tree.baseSha;
  const integration = ctx.store.runtime.worktree(task.id, null);
  const depSources = [tree.repoRoot, tree.path, ...(integration ? [integration.path] : [])];
  return (await checkCandidate(ctx, tree.repoRoot, baseSha, sha, scripts, depSources, cancel)).map(({ output, ...result }) =>
    result.status === 'passed' ? result : { ...result, ...(output ? { output: output.slice(-600) } : {}) },
  );
}

export async function checkCandidate(
  ctx: OrchestratorContext,
  repoRoot: string,
  baseSha: string | null,
  sha: string,
  scripts: readonly string[],
  depSources: string[],
  cancel?: AbortSignal,
  opts?: { perCheckMs?: number; batchMs?: number; runCheck?: typeof runReviewCheck },
): Promise<import('@swarmide/shared').ReviewCheckResult[]> {
  const perCheckMs = opts?.perCheckMs ?? PER_CHECK_TIMEOUT_MS;
  const batchMs = opts?.batchMs ?? batchCheckTimeoutMs(scripts.length, perCheckMs);
  const executeCheck = opts?.runCheck ?? runReviewCheck;
  const batchSeconds = Math.max(1, Math.round(batchMs / 1_000));
  const batchDeadline = AbortSignal.timeout(batchMs);
  const signal = cancel ? AbortSignal.any([cancel, batchDeadline]) : batchDeadline;
  const [base, candidate] = await Promise.all([
    baseSha ? readCheckManifest(repoRoot, baseSha, 'package.json') : undefined,
    readCheckManifest(repoRoot, sha, 'package.json'),
  ]);
  const baselineScripts = scriptDefinitions(base);
  const candidateScripts = scriptDefinitions(candidate);
  const results: import('@swarmide/shared').ReviewCheckResult[] = [];
  for (const script of scripts) {
    const command = reviewCheckCommand(script, {});
    if (cancel?.aborted) {
      results.push({ command, status: 'unavailable', exitCode: null, output: '检查已取消。' });
      break;
    }
    if (batchDeadline.aborted) {
      results.push({ command, status: 'timed_out', exitCode: null, output: `提审检查已到总时间上限（${batchSeconds} 秒）。` });
      continue;
    }
    if (typeof baselineScripts[script] !== 'string' || !baselineScripts[script].trim()) {
      results.push({
        command,
        status: 'unavailable',
        exitCode: null,
        output: `仓库基线的 package.json 没有 ${script} 脚本，无法按约定检查。`,
      });
      continue;
    }
    if ([script, `pre${script}`, `post${script}`].some((name) => baselineScripts[name] !== candidateScripts[name])) {
      results.push({ command, status: 'failed', exitCode: null, output: '候选提交改写了检查入口，内核不运行改写后的检查。' });
      continue;
    }
    const result = await executeCheck(repoRoot, sha, script, signal, (source, target) => ctx.worktrees.cloneDependencies(source, target), {
      depSources,
      timeoutMs: perCheckMs,
    });
    if (cancel?.aborted) {
      results.push({ command, status: 'unavailable', exitCode: null, output: '检查已取消。' });
      break;
    }
    if (batchDeadline.aborted) {
      const cleaned = result.output.replace(/^检查已取消。\n?/, '');
      const output =
        result.status === 'timed_out'
          ? result.output
          : [`提审检查已到总时间上限（${batchSeconds} 秒）。`, cleaned].filter(Boolean).join('\n');
      results.push({ command, status: 'timed_out', exitCode: null, output });
      continue;
    }
    results.push({ command, status: result.status, exitCode: result.exitCode, output: result.output });
    if (result.status === 'failed') break;
  }
  return results;
}

/** What a background check needs to judge whether its result still applies. */
export interface PreflightSubmission {
  task: Task;
  authorSeat: Seat;
  existing: Assignment | null;
  assignment: Assignment;
  deliverySha: string;
  checkerSeats: Seat[];
}

const isOpen = (ctx: OrchestratorContext, { task, authorSeat }: PreflightSubmission): boolean => {
  const latest = ctx.store.tasks.getTask(task.id);
  return (
    !ctx.isClosed() &&
    !!latest &&
    latest.status !== 'archived' &&
    latest.status !== 'completed' &&
    ctx.store.tasks.getSeat(task.id, authorSeat.id)?.lifecycle === 'active'
  );
};

function preflightStateChanged(ctx: OrchestratorContext, sub: PreflightSubmission): boolean {
  const { store } = ctx;
  const { task, authorSeat, assignment, checkerSeats } = sub;
  if (!isOpen(ctx, sub) || store.tasks.seatExt(task.id, authorSeat.id).frozenReason) return true;
  if (checkerSeats.some((c) => store.tasks.getSeat(task.id, c.id)?.lifecycle !== 'active')) return true;
  if (JSON.stringify(store.tasks.getTask(task.id)?.contract) !== JSON.stringify(task.contract)) return true;
  const cur = store.workflow.getAssignment(task.id, assignment.id);
  return (
    !cur ||
    cur.state !== 'verifying' ||
    cur.reviewRound !== assignment.reviewRound ||
    cur.deliverySha !== assignment.deliverySha ||
    JSON.stringify(cur.checkerSeatIds) !== JSON.stringify(assignment.checkerSeatIds)
  );
}

/** Validates the candidate and its review inputs immediately before the board transaction. */
export async function assertPreflightCurrent(ctx: OrchestratorContext, sub: PreflightSubmission): Promise<void> {
  const stale = () => new KernelError('conflict', '提审候选或审查条件已变化');
  if (preflightStateChanged(ctx, sub)) throw stale();
  if (sub.deliverySha === 'no-git-commit') return;
  const current = await ctx.worktrees.inspectSeatDelivery(sub.task.id, sub.authorSeat.id);
  if (current.sha !== sub.deliverySha || preflightStateChanged(ctx, sub)) throw stale();
}

/** Returns a stale or failed candidate, or escalates repeated failures to the lead. */
export function returnPreflight(
  ctx: OrchestratorContext,
  sub: PreflightSubmission,
  preflight: DeliveryPreflightResult[],
  reason: 'failed' | 'stale',
): BoardRecord[] {
  if (!isOpen(ctx, sub)) return [];
  const { store } = ctx;
  const { task, authorSeat, existing, assignment, deliverySha } = sub;
  const ref = formatCommitRef(deliverySha);
  const detail = preflight
    .map(
      ({ command, status, exitCode, output }) =>
        `- ${command}：${REVIEW_CHECK_STATUS_LABEL[status]}${exitCode === null ? '' : `，退出码 ${exitCode}`}${output ? `\n${output}` : ''}`,
    )
    .join('\n');
  return store.tx(() => {
    const cur = store.workflow.getAssignment(task.id, assignment.id);
    if (cur?.state !== 'verifying' || cur.deliverySha !== deliverySha || cur.reviewRound !== assignment.reviewRound) return [];
    const checkFailed = isCheckFailure({ reason, preflight });
    const escalate = checkFailed && store.board.checkFailuresSinceReview(task.id, assignment.id) + 1 >= MAX_CHECK_FAILURES;
    const head =
      reason === 'stale'
        ? `@${authorSeat.handle} 的候选提交 ${ref} 在检查期间有变化（提交、派活、审查人或检查约定），本次检查作废，请确认后重新提审。`
        : escalate
          ? `@${authorSeat.handle} 的候选提交 ${ref} 未通过提审检查，已交主控处理。`
          : `@${authorSeat.handle} 的候选提交 ${ref} 未通过提审检查，没有发给审查人。修复后请重新提审。`;
    store.workflow.updateAssignment(
      task.id,
      assignment.id,
      escalate ? { state: 'arbitrating' } : { state: 'working', deliverySha: existing?.deliverySha ?? null },
      ctx.now(),
    );
    const event = store.board.appendEvent({
      taskId: task.id,
      kind: 'handoff',
      from: { kind: 'kernel' },
      createdAt: ctx.now(),
      body: detail ? `${head}\n${detail}` : head,
      payload: {
        type: 'delivery_preflight_failed',
        assignmentId: assignment.id,
        deliverySha,
        authorSeatId: authorSeat.id,
        reason,
        preflight,
      },
    });
    if (escalate) {
      const pending = appendArbitrationPending(ctx, store.workflow.getAssignment(task.id, assignment.id)!, 'check_failures', [event.seq]);
      return [event, pending];
    }
    store.board.insertDelivery(task.id, event.seq, authorSeat.id, 'handoff');
    return [store.board.getEvent(task.id, event.seq)!];
  });
}
