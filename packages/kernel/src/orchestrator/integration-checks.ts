import type { MergePreviewResult, MergeVerification, ReviewCheckResult, Task, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';
import type { OrchestratorContext } from './context';
import { runReviewCheck } from './review-check-runner';

interface Candidate { targetHead: string; candidateSha: string; }
interface VerificationRun extends Candidate { scripts: string[]; }
interface VerificationReceipt extends VerificationRun { type: 'integration_check_result'; results: ReviewCheckResult[]; }

export class IntegrationChecks {
  private readonly active = new Map<TaskId, { abort: AbortController; done: Promise<void> }>();
  constructor(private readonly ctx: OrchestratorContext) {}

  async cancel(taskId?: TaskId): Promise<void> {
    const checks = [...this.active].filter(([id]) => taskId === undefined || id === taskId);
    for (const [, { abort }] of checks) abort.abort();
    await Promise.allSettled(checks.map(([, { done }]) => done));
  }

  preview(taskId: TaskId, preview: MergePreviewResult): MergePreviewResult {
    const scripts = this.ctx.store.getTask(taskId)?.contract?.integrationChecks;
    if (!scripts?.length) return preview;
    const verification = this.active.has(taskId) ? { scripts, status: 'running' as const, results: [] } : this.result(taskId, { ...preview, scripts });
    return { ...preview, verification };
  }

  requirePassed(task: Task, targetHead: string, candidateSha: string): void {
    const scripts = task.contract?.integrationChecks ?? [];
    if (this.active.has(task.id) || this.result(task.id, { scripts, targetHead, candidateSha }).status !== 'passed')
      throw new KernelError('conflict', '请先通过当前集成候选的全部检查');
  }

  start(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string): { status: 'running' } {
    const task = this.ctx.store.getTask(taskId);
    if (!task || task.status === 'archived' || task.status === 'completed') throw new KernelError('conflict', '任务已结束或不可用');
    const scripts = task.contract?.integrationChecks;
    if (!scripts?.length) throw new KernelError('bad_request', '该任务未约定集成检查');
    if (![expectedTargetHead, expectedCandidateSha].every((sha) => typeof sha === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))
      throw new KernelError('bad_request', '请先获取包含完整 SHA 的合入预览');
    if (this.active.has(taskId)) return { status: 'running' };
    const abort = new AbortController();
    const done = this.run(taskId, { targetHead: expectedTargetHead, candidateSha: expectedCandidateSha, scripts }, abort.signal)
      .catch((error: unknown) => { console.error('集成检查结果记录失败', error); })
      .finally(() => { this.active.delete(taskId); if (!this.ctx.isClosed()) this.ctx.emit('merge/checkUpdated', { taskId }); });
    this.active.set(taskId, { abort, done });
    return { status: 'running' };
  }

  private result(taskId: TaskId, run: VerificationRun): MergeVerification {
    const event = this.ctx.store.lastSystemEvent(taskId, 'integration_check_result');
    const r = event?.from.kind === 'kernel' ? (event.payload as VerificationReceipt) : null;
    if (!r || r.targetHead !== run.targetHead || r.candidateSha !== run.candidateSha || JSON.stringify(r.scripts) !== JSON.stringify(run.scripts))
      return { scripts: run.scripts, status: 'pending', results: [] };
    const passed = run.scripts.length === r.results.length && r.results.every((x) => x.status === 'passed');
    return { scripts: run.scripts, status: passed ? 'passed' : 'failed', results: r.results };
  }

  private async run(taskId: TaskId, run: VerificationRun, signal: AbortSignal): Promise<void> {
    const results: ReviewCheckResult[] = [];
    try {
      const snapshot = await this.ctx.worktrees.prepareMergeCheck(taskId, run.targetHead, run.candidateSha, signal);
      run.candidateSha = snapshot.candidateSha;
      const manifest = await gitExec(snapshot.repoRoot, ['show', `${snapshot.candidateSha}:package.json`], 15_000, { signal });
      const scripts = manifest.code === 0 ? JSON.parse(manifest.stdout)?.scripts : null;
      for (const script of run.scripts) {
        signal.throwIfAborted();
        if (!scripts || !Object.hasOwn(scripts, script) || typeof scripts[script] !== 'string' || !scripts[script].trim()) {
          results.push({ command: `npm run ${script}`, status: 'unavailable', exitCode: null, output: '候选提交中没有此 npm 检查脚本。' });
          continue;
        }
        results.push(await runReviewCheck(snapshot.repoRoot, snapshot.candidateSha, script, signal, (repo, cwd) => this.ctx.worktrees.cloneDependencies(repo, cwd)));
      }
    } catch (error) {
      if (signal.aborted) return;
      for (const script of run.scripts.slice(results.length)) results.push({ command: `npm run ${script}`, status: 'unavailable', exitCode: null, output: (error as Error).message });
    }
    const task = this.ctx.store.getTask(taskId);
    if (signal.aborted || this.ctx.isClosed() || !task || task.status === 'archived' || task.status === 'completed') return;
    const passed = results.length === run.scripts.length && results.every((r) => r.status === 'passed');
    const event = this.ctx.store.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, refs: [], createdAt: this.ctx.now(),
      body: `集成候选 ${run.candidateSha.slice(0, 8)} 的检查${passed ? '全部通过' : '未全部通过'}。`,
      payload: { type: 'integration_check_result', ...run, results } satisfies VerificationReceipt,
    });
    this.ctx.emit('board/appended', { event });
  }
}
