/**
 * Prepares worktrees for the project the user configured: copies local files, then runs the initialization command.
 *
 * Lifecycle: a new seat worktree (or the worktree a forked task's lead works in) is registered as `pending` in the
 * transaction that creates it; the run starts right away in the background, outside the repo mutex, and the seat's
 * next turn waits for it. A failure never blocks the seat: the lead gets a board event, the seat gets the reason in
 * its next turn, and the user can retry. Dismissal, archive, rewind and shutdown kill the process group first.
 */
import path from 'node:path';
import {
  clipPayloadText,
  PROJECT_ENV_COMMAND_MAX,
  PROJECT_ENV_FILES_MAX,
  type AbsPath,
  type EnvironmentRun,
  type EnvironmentRunStatus,
  type ProjectEnvironment,
  type ProjectEnvironmentConfig,
  type Seat,
  type SeatId,
  type TaskId,
  type WorktreeEnvironment,
  type WorktreeInfo,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import type { PidRegistry } from '../util/proc';
import { redactSecrets } from '../util/redact';
import { listWorktree } from '../worktree/delivery-paths';
import {
  isConfigured,
  newEnvironmentRun,
  patchProjectEnvironment,
  projectEnvironment,
  projectEnvironments,
  setWorktreeEnvironment,
  worktreeEnvironment,
  worktreeEnvironments,
} from '../worktree/environment-store';
import { suggestEnvironmentCommands } from '../worktree/environment-suggestions';
import { copyLocalFiles, inspectLocalFiles, localFileCandidates, localFileValues, normalizeLocalPath } from '../worktree/local-files';
import { notifyLeadSystem, requireSeat, type OrchestratorContext } from './context';
import { runEnvironmentCommand, type Confine } from './environment-runner';
import { forkOrigin } from './turns/checkpoint-history';

const ENVIRONMENT_TIMEOUT_MS = 10 * 60_000;
const LOG_CHARS = 4_000;
const FAILED = new Set<EnvironmentRunStatus>(['failed', 'timed_out', 'cancelled']);
const DUE = new Set<EnvironmentRunStatus>(['pending', 'running', 'interrupted']);

type StopStatus = 'cancelled' | 'interrupted';
type Result = Pick<EnvironmentRun, 'status' | 'exitCode' | 'reason' | 'log' | 'warnings'>;

interface ActiveRun {
  runId: string;
  taskId: TaskId | null;
  seatId: SeatId | null;
  controller: AbortController;
  done: Promise<EnvironmentRun>;
}

export interface WorktreeEnvironmentDeps {
  readonly denyRead: readonly string[];
  readonly hasTurn: (seatId: SeatId) => boolean;
  readonly confine?: Confine;
  readonly timeoutMs?: number;
  readonly pids?: Pick<PidRegistry, 'add' | 'remove'>;
}

const seconds = (run: Pick<EnvironmentRun, 'startedAt' | 'finishedAt'>) =>
  Math.max(0, Math.round(((run.finishedAt ?? 0) - (run.startedAt ?? run.finishedAt ?? 0)) / 1000));
const fenced = (log: string) => (log ? `\n输出末尾：\n\`\`\`\n${log.replace(/`{3,}/g, "'''")}\n\`\`\`` : '');

export class WorktreeEnvironments {
  /** Keyed by worktree path; a trial by its throwaway path. */
  private readonly active = new Map<AbsPath, ActiveRun>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: WorktreeEnvironmentDeps,
  ) {}

  // ---- Project settings (RPC only) ----

  async project(projectDir: AbsPath): Promise<ProjectEnvironment> {
    const { repoRoot } = await this.ctx.worktrees.inspectProject(projectDir);
    if (!repoRoot)
      return {
        projectDir,
        unavailableReason: '项目不是 Git 仓库，成员直接在项目目录工作，不需要初始化。',
        config: { initCommand: '', files: [] },
        fileIssues: [],
        suggestions: [],
        fileCandidates: [],
        trial: null,
      };
    const { config, trial } = projectEnvironment(this.ctx.store, repoRoot);
    const [fileIssues, candidates] = await Promise.all([inspectLocalFiles(repoRoot, config.files), localFileCandidates(repoRoot)]);
    return {
      projectDir: repoRoot,
      unavailableReason: null,
      config,
      fileIssues,
      suggestions: suggestEnvironmentCommands(repoRoot),
      fileCandidates: candidates.filter((file) => !config.files.includes(file)),
      trial: trial?.run ?? null,
    };
  }

  async save(projectDir: AbsPath, input: ProjectEnvironmentConfig): Promise<ProjectEnvironment> {
    const { repoRoot } = await this.ctx.worktrees.inspectProject(projectDir);
    if (!repoRoot) throw new KernelError('bad_request', '项目不是 Git 仓库，没有成员工作树可以初始化');
    const initCommand = input.initCommand.trim();
    if (initCommand.length > PROJECT_ENV_COMMAND_MAX || initCommand.includes('\0'))
      throw new KernelError('bad_request', `初始化命令不能超过 ${PROJECT_ENV_COMMAND_MAX} 个字符`);
    const files = [...new Set(input.files.map(normalizeLocalPath))];
    if (files.length > PROJECT_ENV_FILES_MAX) throw new KernelError('bad_request', `带入的路径不能超过 ${PROJECT_ENV_FILES_MAX} 个`);
    const issues = await inspectLocalFiles(repoRoot, files);
    if (issues.length > 0) throw new KernelError('bad_request', issues.map((i) => i.reason).join('\n'));
    patchProjectEnvironment(this.ctx.store, repoRoot, { config: { initCommand, files } });
    return this.project(projectDir);
  }

  async startTrial(projectDir: AbsPath): Promise<EnvironmentRun> {
    const { store, worktrees } = this.ctx;
    const project = await worktrees.inspectProject(projectDir);
    const { repoRoot, repoHash } = project;
    if (!repoRoot || !repoHash) throw new KernelError('bad_request', '项目不是 Git 仓库，没有成员工作树可以初始化');
    this.assertOpen();
    const { config, trial } = projectEnvironment(store, repoRoot);
    if (!isConfigured(config)) throw new KernelError('bad_request', '请先保存初始化命令或要带入的文件');
    if (trial?.path && this.active.has(trial.path)) return trial.run;
    if (trial?.path) {
      // Only one path is remembered, so an earlier leftover goes first.
      if (!(await worktrees.discardTrialWorktree(repoRoot, trial.path)))
        throw new KernelError('conflict', `上次试运行的临时工作树没能删除，请先手动处理：${trial.path}`);
      patchProjectEnvironment(store, repoRoot, { trial: { run: trial.run, path: null } });
      return this.startTrial(projectDir);
    }
    const run = this.started(newEnvironmentRun(repoRoot, { taskId: null, seatId: null }));
    const wtPath = path.join(worktrees.rootDir, repoHash, '_trial', newId('t').slice(2)) as AbsPath;
    const write = (next: EnvironmentRun, at: AbsPath | null) => {
      patchProjectEnvironment(store, repoRoot, { trial: { run: next, path: at } });
      this.ctx.emit('projectEnv/updated', { run: next });
    };
    write(run, wtPath);
    this.launch(wtPath, run, async (signal) => {
      const result = await this.attempt(signal, async () => {
        await worktrees.createTrialWorktree(project, wtPath);
        return this.prepare(repoRoot, wtPath, config, signal);
      });
      const removed = await worktrees.discardTrialWorktree(repoRoot, wtPath).catch(() => false);
      const warnings = removed ? result.warnings : [...result.warnings, `临时工作树没能删除，下次试运行或启动时会再清理：${wtPath}`];
      const finished = { ...run, ...result, warnings, finishedAt: this.ctx.now() };
      write(finished, removed ? null : wtPath);
      return finished;
    });
    return run;
  }

  // ---- Seat worktrees ----

  /** The worktree this seat's turns run in, when it is one the kernel initializes. */
  private worktreeOf(taskId: TaskId, seat: Seat): WorktreeInfo | null {
    const { store } = this.ctx;
    if (seat.role === 'member') return seat.access === 'write' ? store.runtime.worktree(taskId, seat.id) : null;
    const origin = forkOrigin(store, taskId);
    return origin && origin.isolatedWorktree !== false ? store.runtime.worktree(taskId, null) : null;
  }

  worktree(taskId: TaskId, seatId: SeatId): WorktreeEnvironment {
    const wt = this.worktreeOf(taskId, requireSeat(this.ctx.store, taskId, seatId));
    if (!wt) return { configured: false, run: null };
    return {
      configured: isConfigured(projectEnvironment(this.ctx.store, wt.repoRoot).config),
      run: worktreeEnvironment(this.ctx.store, wt.path)?.run ?? null,
    };
  }

  /** Whether the seat's next turn has to wait for `settle`. */
  isDue(seat: Seat): boolean {
    const wt = this.worktreeOf(seat.taskId, seat);
    const record = wt && worktreeEnvironment(this.ctx.store, wt.path);
    return Boolean(record && DUE.has(record.run.status));
  }

  /** Starts a due initialization in the background. */
  begin(seat: Seat): void {
    void this.settle(seat);
  }

  /** Resolves once the seat's worktree has been initialized, or the attempt ended. Never rejects. */
  async settle(seat: Seat): Promise<void> {
    const wt = this.worktreeOf(seat.taskId, seat);
    if (!wt || !this.isDue(seat) || this.ctx.isClosed() || this.ctx.store.tasks.getTask(seat.taskId)?.status === 'archived') return;
    await this.start(wt).done.catch(() => undefined);
  }

  /** User action: initialize an existing worktree again. */
  rerun(taskId: TaskId, seatId: SeatId): EnvironmentRun {
    const { store } = this.ctx;
    this.assertOpen();
    const seat = requireSeat(store, taskId, seatId);
    if (store.tasks.getTask(taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档，不能初始化工作树');
    if (seat.lifecycle !== 'active') throw new KernelError('conflict', `成员 @${seat.handle} 当前不在岗`);
    const wt = this.worktreeOf(taskId, seat);
    if (!wt) throw new KernelError('conflict', `@${seat.handle} 还没有独立工作树`);
    if (this.active.has(wt.path)) return worktreeEnvironment(store, wt.path)!.run;
    if (!isConfigured(projectEnvironment(store, wt.repoRoot).config))
      throw new KernelError('bad_request', '这个项目还没有设置初始化命令或要带入的文件，请先到「设置 → 项目环境」填写');
    // The command would change files under a working member.
    if (this.deps.hasTurn(seatId)) throw new KernelError('conflict', `@${seat.handle} 正在工作，请等这一回合结束再初始化`);
    this.start(wt);
    return worktreeEnvironment(store, wt.path)!.run;
  }

  /** What the seat must know about its environment, to prepend to its next turn; `delivered` marks it as told. */
  notice(seat: Seat): { text: string; delivered: () => void } | null {
    const { store } = this.ctx;
    const wt = this.worktreeOf(seat.taskId, seat);
    const record = wt && worktreeEnvironment(store, wt.path);
    if (!wt || !record?.noticeDue) return null;
    const { run } = record;
    const warnings = run.warnings.map((w) => `\n- ${w}`).join('');
    const text = FAILED.has(run.status)
      ? `[内核提示] 你的工作树环境没有就绪：${run.reason}。依赖或本地配置可能缺失，主控已收到通知。能在自己的工作树里修复就先修复，否则向主控说明，不要把环境问题当成代码缺陷。${warnings}${fenced(run.log)}`
      : `[内核提示] 你的工作树环境已初始化完成。${warnings}`;
    return {
      text,
      delivered: () => {
        const now = worktreeEnvironment(store, wt.path);
        if (now?.run.runId === run.runId) setWorktreeEnvironment(store, wt.path, { ...now, noticeDue: false });
      },
    };
  }

  // ---- Stopping ----

  cancel(runId: string): { cancelled: boolean } {
    const hit = [...this.active.values()].find((run) => run.runId === runId);
    hit?.controller.abort('cancelled' satisfies StopStatus);
    return { cancelled: Boolean(hit) };
  }

  /** Kills the matching runs and waits for them. They stay due, so a seat that lives on initializes again. */
  async stop(taskId: TaskId, seatId?: SeatId): Promise<void> {
    await this.interrupt((run) => run.taskId === taskId && (seatId === undefined || run.seatId === seatId));
  }

  async shutdown(): Promise<void> {
    await this.interrupt(() => true);
  }

  private async interrupt(match: (run: ActiveRun) => boolean): Promise<void> {
    const hits = [...this.active.values()].filter(match);
    for (const run of hits) run.controller.abort('interrupted' satisfies StopStatus);
    await Promise.allSettled(hits.map((run) => run.done));
  }

  /** After a crash: runs that never finished are due again, and a leftover trial worktree is removed. */
  async reconcileOnStartup(): Promise<void> {
    const { store } = this.ctx;
    const lost = (run: EnvironmentRun): EnvironmentRun =>
      run.status === 'running' ? { ...run, status: 'interrupted', finishedAt: this.ctx.now(), reason: '应用退出，初始化被中断' } : run;
    for (const [wtPath, record] of worktreeEnvironments(store))
      if (record.run.status === 'running') setWorktreeEnvironment(store, wtPath, { ...record, run: lost(record.run) });
    for (const [repoRoot, { trial }] of projectEnvironments(store)) {
      if (!trial || (!trial.path && trial.run.status !== 'running')) continue;
      const removed = !trial.path || (await this.ctx.worktrees.discardTrialWorktree(repoRoot, trial.path).catch(() => false));
      patchProjectEnvironment(store, repoRoot, { trial: { run: lost(trial.run), path: removed ? null : trial.path } });
    }
  }

  // ---- One run ----

  private assertOpen(): void {
    if (this.ctx.isClosed()) throw new KernelError('conflict', '应用正在退出');
  }

  private started(run: EnvironmentRun): EnvironmentRun {
    return { ...run, status: 'running', startedAt: this.ctx.now() };
  }

  private launch(key: AbsPath, run: EnvironmentRun, work: (signal: AbortSignal) => Promise<EnvironmentRun>): ActiveRun {
    const controller = new AbortController();
    const done = work(controller.signal).finally(() => this.active.delete(key));
    done.catch((err) => console.error('工作树初始化结果写入失败', err));
    const active = { runId: run.runId, taskId: run.taskId, seatId: run.seatId, controller, done };
    this.active.set(key, active);
    return active;
  }

  private start(wt: WorktreeInfo): ActiveRun {
    const running = this.active.get(wt.path);
    if (running) return running;
    const { store } = this.ctx;
    const { config } = projectEnvironment(store, wt.repoRoot);
    const previous = worktreeEnvironment(store, wt.path);
    const run = this.started(newEnvironmentRun(wt.repoRoot, wt));
    // Protected before the first byte is copied, so a crash in between cannot leave a deliverable copy.
    const localPaths = [...new Set([...(previous?.localPaths ?? []), ...config.files])];
    setWorktreeEnvironment(store, wt.path, {
      run,
      localPaths,
      noticeDue: false,
      failureReported: previous?.failureReported ?? false,
    });
    this.ctx.emit('projectEnv/updated', { run });
    return this.launch(wt.path, run, async (signal) => {
      const result = await this.attempt(signal, () => this.prepare(wt.repoRoot, wt.path, config, signal, wt));
      return this.finish(wt, { ...run, ...result, finishedAt: this.ctx.now() });
    });
  }

  private async attempt(signal: AbortSignal, work: () => Promise<Result>): Promise<Result> {
    const failed = (reason: string): Result => ({ status: 'failed', exitCode: null, reason, log: '', warnings: [] });
    let result: Result;
    try {
      result = await work();
    } catch (err) {
      result = failed(redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 1_000));
    }
    if (!signal.aborted) return result;
    const status = signal.reason as StopStatus;
    return { ...result, status, reason: status === 'cancelled' ? '用户取消了初始化' : '初始化被中断，下次开工前会重新执行' };
  }

  private async prepare(
    repoRoot: AbsPath,
    wtPath: AbsPath,
    config: ProjectEnvironmentConfig,
    signal: AbortSignal,
    wt?: WorktreeInfo,
  ): Promise<Result> {
    const before = await listWorktree(wtPath);
    const register = async () => (wt ? this.registerOutput(wt, config, before) : this.outputWarnings(before, await listWorktree(wtPath)));
    try {
      await copyLocalFiles(repoRoot, wtPath, config.files, signal);
    } catch (err) {
      await register();
      throw err;
    }
    if (!config.initCommand) return { status: 'ready', exitCode: null, reason: null, log: '', warnings: await register() };
    const timeoutMs = this.deps.timeoutMs ?? ENVIRONMENT_TIMEOUT_MS;
    const request = {
      command: config.initCommand,
      cwd: wtPath,
      denyRead: this.deps.denyRead,
      timeoutMs,
      signal,
      pids: this.deps.pids,
    };
    const res = await runEnvironmentCommand(request, this.deps.confine);
    const warnings = await register();
    let log = res.output;
    for (const value of await localFileValues(wtPath, config.files)) log = log.split(value).join('[REDACTED]');
    log = redactSecrets(log);
    if (log.length > LOG_CHARS) log = `…（仅保留末尾 ${LOG_CHARS} 字符）\n${log.slice(-LOG_CHARS)}`;
    const reason = res.refused
      ? redactSecrets(res.refused)
      : res.timedOut
        ? `初始化命令超过 ${Math.round(timeoutMs / 60_000)} 分钟没有结束，已终止`
        : res.exitCode === 0
          ? null
          : res.exitCode === null
            ? '初始化命令被系统终止'
            : `初始化命令失败，退出码 ${res.exitCode}`;
    const status = res.refused ? 'failed' : res.timedOut ? 'timed_out' : reason ? 'failed' : 'ready';
    return { status, exitCode: res.exitCode, reason, log, warnings };
  }

  /**
   * Whatever the run created is kernel-provided: ignored output (`.venv`) must not make a finished worktree look like
   * it holds user files, and output Git does not ignore must not be committed as the member's work.
   */
  private async registerOutput(
    wt: WorktreeInfo,
    config: ProjectEnvironmentConfig,
    before: Awaited<ReturnType<typeof listWorktree>>,
  ): Promise<string[]> {
    const { store } = this.ctx;
    const after = await listWorktree(wt.path);
    const strip = (p: string) => p.replace(/\/+$/, '');
    const added = (kind: 'ignored' | 'untracked') => [...after[kind]].filter((p) => !before[kind].has(p)).map(strip);
    const current = store.runtime.worktreeByPath(wt.path);
    if (current) {
      const clonedDeps = [...new Set([...current.clonedDeps, ...config.files, ...added('ignored')])];
      store.runtime.updateWorktree(wt.path, { clonedDeps });
    }
    const record = worktreeEnvironment(store, wt.path);
    const generated = added('untracked');
    if (record && generated.length > 0)
      setWorktreeEnvironment(store, wt.path, { ...record, localPaths: [...new Set([...record.localPaths, ...generated])] });
    return this.outputWarnings(before, after);
  }

  private outputWarnings(before: Awaited<ReturnType<typeof listWorktree>>, after: Awaited<ReturnType<typeof listWorktree>>): string[] {
    const added = (kind: 'untracked' | 'tracked') => [...after[kind]].filter((p) => !before[kind].has(p));
    const names = (paths: string[]) => paths.slice(0, 5).join('、') + (paths.length > 5 ? ` 等 ${paths.length} 项` : '');
    const generated = added('untracked');
    const changed = added('tracked');
    return [
      ...(generated.length ? [`初始化生成了没有被 Git 忽略的 ${names(generated)}，内核不会提交它们，建议加入 .gitignore`] : []),
      ...(changed.length ? [`初始化改动了已跟踪的文件 ${names(changed)}，会随成员的交付一起提交，建议换成不改锁文件的命令`] : []),
    ];
  }

  private finish(wt: WorktreeInfo, run: EnvironmentRun): EnvironmentRun {
    const { store } = this.ctx;
    const record = worktreeEnvironment(store, wt.path);
    if (!record) return run;
    const failed = FAILED.has(run.status);
    const recovered = run.status === 'ready' && record.failureReported;
    const seat = wt.seatId ? store.tasks.getSeat(wt.taskId, wt.seatId) : null;
    const gone = store.tasks.getTask(wt.taskId)?.status === 'archived' || (wt.seatId !== null && seat?.lifecycle === 'dismissed');
    store.tx(() => {
      setWorktreeEnvironment(store, wt.path, {
        ...record,
        run,
        noticeDue: failed || recovered || run.warnings.length > 0,
        failureReported: failed || (record.failureReported && !recovered),
      });
      if (!gone && (failed || recovered)) this.report(wt, seat, run, failed);
    });
    this.ctx.emit('projectEnv/updated', { run });
    return run;
  }

  /** The lead decides what a broken environment means for the work. A forked task's lead reads its own notice instead. */
  private report(wt: WorktreeInfo, seat: Seat | null, run: EnvironmentRun, failed: boolean): void {
    const task = this.ctx.store.tasks.getTask(wt.taskId);
    if (!task) return;
    const who = seat ? `@${seat.handle} 的工作树` : '主控的独立工作树';
    const base = { seatId: wt.seatId, runId: run.runId, durationMs: Math.max(0, (run.finishedAt ?? 0) - (run.startedAt ?? 0)) };
    const reason = clipPayloadText(run.reason ?? '', 1_024);
    const log = clipPayloadText(run.log, 3_072, true);
    const body = failed
      ? `${who}环境没有就绪：${reason}（用时 ${seconds(run)} 秒）。成员仍可开工，原因会附在 TA 的下一回合开头；用户可在成员详情里重试，或到「设置 → 项目环境」修改。${fenced(log)}`
      : `${who}环境已重新初始化成功（用时 ${seconds(run)} 秒）。`;
    notifyLeadSystem(this.ctx, wt.taskId, seat ? task.leadSeatId : null, body, {
      payload: failed
        ? { type: 'environment_failed', ...base, reason, exitCode: run.exitCode, log }
        : { type: 'environment_ready', ...base },
      drain: Boolean(seat),
    });
  }
}
