import {
  clipPayloadText,
  payloadBudgetFor,
  payloadBytes,
  type MergePreviewResult,
  type MergeVerification,
  type ReviewCheckResult,
  type DeliveryPreflightResult,
  type Task,
  type TaskId,
  type AssignmentId,
} from '@swarmide/shared';
import type { BackgroundChecks } from './background-checks';
import { KernelError } from '../../errors';
import { withPlacement } from '../../util/placement';
import { gitExec } from '../../worktree/git';
import { SHA_RE, type OrchestratorContext } from '../context';

import { checkCandidate, checkDelivery } from './delivery-preflight';

interface Candidate {
  targetHead: string;
  candidateSha: string;
}
interface VerificationRun extends Candidate {
  assignmentId?: AssignmentId;
  scripts: string[];
}
interface VerificationReceipt extends VerificationRun {
  type: 'integration_check_result';
  results: ReviewCheckResult[];
}

function verificationReceipt(run: VerificationRun, results: ReviewCheckResult[]): VerificationReceipt {
  const receipt: VerificationReceipt = {
    type: 'integration_check_result',
    ...run,
    results: results.map((result) => ({ ...result, output: '' })),
  };
  let available = payloadBudgetFor('system:integration_check_result') - payloadBytes(withPlacement('system', receipt, null, []));
  for (const [i, result] of results.entries()) {
    const output = clipPayloadText(result.output, Math.floor(available / (results.length - i)) + 2, true);
    receipt.results[i]!.output = output;
    available -= payloadBytes(output) - 2;
  }
  return receipt;
}

const isTaskClosed = (task: Task | null | undefined): boolean => !task || task.status === 'archived' || task.status === 'completed';
export class IntegrationChecks {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly checks: BackgroundChecks,
  ) {}

  preview(taskId: TaskId, preview: MergePreviewResult): MergePreviewResult {
    const scripts = this.ctx.store.tasks.getTask(taskId)?.contract?.deliveryChecks;
    if (!scripts?.length) return preview;
    const verification = this.checks.hasMergePreview(taskId)
      ? { scripts, status: 'running' as const, results: [] }
      : this.result(taskId, { ...preview, scripts });
    return { ...preview, verification };
  }

  requirePassed(task: Task, targetHead: string, candidateSha: string): void {
    const scripts = task.contract?.deliveryChecks ?? [];
    if (this.checks.hasMergePreview(task.id) || this.result(task.id, { scripts, targetHead, candidateSha }).status !== 'passed')
      throw new KernelError('conflict', '请先通过当前集成候选的全部检查');
  }

  start(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string): { status: 'running' } {
    const task = this.ctx.store.tasks.getTask(taskId);
    if (isTaskClosed(task)) throw new KernelError('conflict', '任务已结束或不可用');
    const scripts = task!.contract?.deliveryChecks;
    if (!scripts?.length) throw new KernelError('bad_request', '该任务未约定集成检查');
    if (![expectedTargetHead, expectedCandidateSha].every((sha) => typeof sha === 'string' && SHA_RE.test(sha)))
      throw new KernelError('bad_request', '请先获取包含完整 SHA 的合入预览');
    if (this.checks.hasMergePreview(taskId)) return { status: 'running' };
    void this.checks
      .run({ kind: 'merge-preview', taskId }, (signal) =>
        this.run(taskId, { targetHead: expectedTargetHead, candidateSha: expectedCandidateSha, scripts }, signal),
      )
      .catch((error: unknown) => {
        console.error('集成检查结果记录失败', error);
      })
      .finally(() => {
        if (!this.ctx.isClosed()) this.ctx.emit('merge/checkUpdated', { taskId });
      });
    return { status: 'running' };
  }

  private result(taskId: TaskId, run: VerificationRun): MergeVerification {
    const r = this.ctx.store.execution
      .kernelEventsOfType(taskId, 'integration_check_result')
      .map(({ payload }) => payload as unknown as VerificationReceipt)
      .findLast(
        (receipt) =>
          receipt.targetHead === run.targetHead &&
          receipt.candidateSha === run.candidateSha &&
          JSON.stringify(receipt.scripts) === JSON.stringify(run.scripts),
      );
    if (!r) return { scripts: run.scripts, status: 'pending', results: [] };
    const passed = run.scripts.length === r.results.length && r.results.every((x) => x.status === 'passed');
    return { scripts: run.scripts, status: passed ? 'passed' : 'failed', results: r.results };
  }

  private async run(taskId: TaskId, run: VerificationRun, signal: AbortSignal): Promise<void> {
    const results: ReviewCheckResult[] = [];
    try {
      const snapshot = await this.ctx.worktrees.prepareMergeCheck(taskId, run.targetHead, run.candidateSha, signal);
      run.candidateSha = snapshot.candidateSha;
      const baseline = this.ctx.store.tasks.getTask(taskId)?.baseSha ?? run.targetHead;
      results.push(
        ...(await checkCandidate(this.ctx, snapshot.repoRoot, baseline, snapshot.candidateSha, run.scripts, [snapshot.repoRoot], signal)),
      );
    } catch (error) {
      if (signal.aborted) return;
      for (const script of run.scripts.slice(results.length))
        results.push({ command: `npm run ${script}`, status: 'unavailable', exitCode: null, output: (error as Error).message });
    }
    if (signal.aborted || this.ctx.isClosed() || isTaskClosed(this.ctx.store.tasks.getTask(taskId))) return;
    const passed = results.length === run.scripts.length && results.every((r) => r.status === 'passed');
    const event = this.ctx.store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      refs: [],
      createdAt: this.ctx.now(),
      body: `集成候选 ${run.candidateSha.slice(0, 8)} 的检查${passed ? '全部通过' : '未全部通过'}。`,
      payload: verificationReceipt(run, results),
    });
    this.ctx.emit('board/appended', { event });
  }

  async checkIntegrated(taskId: TaskId, candidateSha: string, assignmentId: AssignmentId): Promise<DeliveryPreflightResult[]> {
    const task = this.ctx.store.tasks.getTask(taskId);
    if (!task?.contract?.deliveryChecks?.length || isTaskClosed(task)) return [];
    return this.checks.run({ kind: 'integration-worktree', taskId }, async (signal) => {
      const results = await checkDelivery(this.ctx, task, null, candidateSha, signal);
      const current = this.ctx.store.runtime.worktree(taskId, null);
      if (signal.aborted || this.ctx.isClosed() || isTaskClosed(this.ctx.store.tasks.getTask(taskId))) return [];
      const fresh = current ? await gitExec(current.path, ['rev-parse', 'HEAD']) : null;
      const applicable =
        fresh?.code === 0 &&
        fresh.stdout.trim() === candidateSha &&
        JSON.stringify(this.ctx.store.tasks.getTask(taskId)?.contract?.deliveryChecks) === JSON.stringify(task.contract?.deliveryChecks);
      if (!applicable) throw new KernelError('conflict', '集成结果或检查约定已变化，请重新验收');
      const passed = results.every((r) => r.status === 'passed');
      const event = this.ctx.store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        createdAt: this.ctx.now(),
        body: `集成结果 ${candidateSha.slice(0, 8)} 的交付检查${passed ? '全部通过' : '未全部通过'}。`,
        payload: verificationReceipt(
          { assignmentId, candidateSha, targetHead: candidateSha, scripts: task.contract!.deliveryChecks! },
          results.map((result) => ({ ...result, output: result.output ?? '' })),
        ),
      });
      this.ctx.emit('board/appended', { event });
      return results;
    });
  }
}
