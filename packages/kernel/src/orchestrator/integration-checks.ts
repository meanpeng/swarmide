import fs from 'node:fs';
import path from 'node:path';
import type { MergePreviewResult, MergeVerification, ReviewCheckResult, Task, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';
import { parseIntegrationCheckNames, SHA_RE, type OrchestratorContext } from './context';
import { findNpm, runReviewCheck, spawnCapturedProcess } from './review-check-runner';

const WORKTREE_CHECK_TIMEOUT_MS = 180_000;
const WORKTREE_OUTPUT_BYTES = 16_000;

export interface WorktreeCheckItem extends ReviewCheckResult { script: string; }

export interface WorktreeIntegrationCheckReport {
  integrationWorktree: string;
  integrationHead: string | null;
  passed: boolean;
  results: WorktreeCheckItem[];
}

interface Candidate { targetHead: string; candidateSha: string; }
interface VerificationRun extends Candidate { scripts: string[]; }
interface VerificationReceipt extends VerificationRun { type: 'integration_check_result'; results: ReviewCheckResult[]; }

const isTaskClosed = (task: Task | null | undefined): boolean => !task || task.status === 'archived' || task.status === 'completed';
const hasDefinedScript = (scripts: Record<string, unknown> | null, name: string): boolean =>
  Boolean(scripts && Object.hasOwn(scripts, name) && typeof scripts[name] === 'string' && (scripts[name] as string).trim());

export class IntegrationChecks {
  private readonly active = new Map<TaskId, { abort: AbortController; done: Promise<void> }>();
  private readonly activeWorktreeRuns = new Set<{ taskId: TaskId; abort: AbortController }>();
  constructor(private readonly ctx: OrchestratorContext) {}

  async cancel(taskId?: TaskId): Promise<void> {
    const checks = [...this.active].filter(([id]) => taskId === undefined || id === taskId);
    for (const [, { abort }] of checks) abort.abort();
    for (const run of this.activeWorktreeRuns) if (taskId === undefined || run.taskId === taskId) run.abort.abort();
    await Promise.allSettled(checks.map(([, { done }]) => done));
  }

  preview(taskId: TaskId, preview: MergePreviewResult): MergePreviewResult {
    const scripts = this.ctx.store.tasks.getTask(taskId)?.contract?.integrationChecks;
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
    const task = this.ctx.store.tasks.getTask(taskId);
    if (isTaskClosed(task)) throw new KernelError('conflict', '任务已结束或不可用');
    const scripts = task!.contract?.integrationChecks;
    if (!scripts?.length) throw new KernelError('bad_request', '该任务未约定集成检查');
    if (![expectedTargetHead, expectedCandidateSha].every((sha) => typeof sha === 'string' && SHA_RE.test(sha)))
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
    const event = this.ctx.store.board.lastSystemEvent(taskId, 'integration_check_result');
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
      const scripts = manifest.code === 0 ? (JSON.parse(manifest.stdout)?.scripts as Record<string, unknown> | null) : null;
      for (const script of run.scripts) {
        signal.throwIfAborted();
        results.push(!hasDefinedScript(scripts, script)
          ? { command: `npm run ${script}`, status: 'unavailable', exitCode: null, output: '候选提交中没有此 npm 检查脚本。' }
          : await runReviewCheck(snapshot.repoRoot, snapshot.candidateSha, script, signal, (repo, cwd) => this.ctx.worktrees.cloneDependencies(repo, cwd)));
      }
    } catch (error) {
      if (signal.aborted) return;
      for (const script of run.scripts.slice(results.length)) results.push({ command: `npm run ${script}`, status: 'unavailable', exitCode: null, output: (error as Error).message });
    }
    if (signal.aborted || this.ctx.isClosed() || isTaskClosed(this.ctx.store.tasks.getTask(taskId))) return;
    const passed = results.length === run.scripts.length && results.every((r) => r.status === 'passed');
    const event = this.ctx.store.board.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, refs: [], createdAt: this.ctx.now(),
      body: `集成候选 ${run.candidateSha.slice(0, 8)} 的检查${passed ? '全部通过' : '未全部通过'}。`,
      payload: { type: 'integration_check_result', ...run, results } satisfies VerificationReceipt,
    });
    this.ctx.emit('board/appended', { event });
  }

  async runInWorktree(taskId: TaskId, args: Record<string, unknown>): Promise<WorktreeIntegrationCheckReport> {
    const task = this.ctx.store.tasks.getTask(taskId);
    if (isTaskClosed(task)) throw new KernelError('conflict', '任务已结束或不可用');
    let scripts: string[];
    if (args.scripts !== undefined) {
      scripts = parseIntegrationCheckNames(args.scripts);
    } else {
      const configured = task!.contract?.integrationChecks;
      if (!configured?.length) throw new KernelError('bad_request', '该任务未约定集成检查，请先在 set_task_contract 中配置 integrationChecks 或通过 scripts 参数指定。');
      scripts = [...new Set(configured)];
    }

    const integration = await this.ctx.worktrees.ensureIntegration(taskId);
    if (!integration || !fs.existsSync(integration.path)) throw new KernelError('conflict', '该任务没有可用的 Git 集成分支工作树，无法执行集成检查。');
    const headRes = await gitExec(integration.path, ['rev-parse', 'HEAD'], 15_000);
    const integrationHead = headRes.code === 0 ? headRes.stdout.trim() : integration.headSha;

    let pkgScripts: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(integration.path, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
      pkgScripts = parsed?.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : null;
    } catch { pkgScripts = null; }

    const { node, cli } = findNpm();
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: [path.dirname(node), process.env.PATH ?? ''].filter(Boolean).join(path.delimiter), CI: 'true', NO_COLOR: '1' };
    const runHandle = { taskId, abort: new AbortController() };
    this.activeWorktreeRuns.add(runHandle);
    const results: WorktreeCheckItem[] = [];
    try {
      for (const script of scripts) {
        const command = `npm run ${script}`;
        if (runHandle.abort.signal.aborted) {
          results.push({ script, command, status: 'unavailable', exitCode: null, output: '检查已取消。' });
          continue;
        }
        if (!hasDefinedScript(pkgScripts, script)) {
          results.push({ script, command, status: 'unavailable', exitCode: null, output: '集成分支 package.json 中没有此 npm 检查脚本。' });
          continue;
        }
        const { exitCode, logs, timedOut, startupError } = await spawnCapturedProcess(
          node, [cli, 'run', script],
          { cwd: integration.path, env, timeoutMs: WORKTREE_CHECK_TIMEOUT_MS, outputBytes: WORKTREE_OUTPUT_BYTES, signal: runHandle.abort.signal },
        );
        if (timedOut) results.push({ script, command, status: 'timed_out', exitCode: null, output: ['检查超时（180 秒）。', logs].filter(Boolean).join('\n') });
        else if (runHandle.abort.signal.aborted || startupError || exitCode === null) {
          const reason = runHandle.abort.signal.aborted ? '检查已取消。' : startupError ?? '检查命令未能正常运行。';
          results.push({ script, command, status: 'unavailable', exitCode: null, output: [reason, logs].filter(Boolean).join('\n') });
        } else {
          results.push({ script, command, status: exitCode === 0 ? 'passed' : 'failed', exitCode, output: logs });
        }
      }
    } finally {
      this.activeWorktreeRuns.delete(runHandle);
    }
    return { integrationWorktree: integration.path, integrationHead, passed: results.length === scripts.length && results.every((r) => r.status === 'passed'), results };
  }
}
