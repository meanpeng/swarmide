import {
  formatCommitRef, type Assignment, type AssignmentId, type BoardEvent, type BoardSeq,
  type ReviewCheckResult, type ReviewCheckResultPayload, type Seat, type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';
import type { OrchestratorContext } from './context';
import { isProjectCheckName } from './project-scripts';
import { isSafeReviewCheckFilter, runReviewCheck, type ExtendedReviewCheckResult } from './review-check-runner';

const STATUS_LABEL: Record<ReviewCheckResult['status'], string> = { passed: '通过', failed: '失败', unavailable: '未能执行', timed_out: '超时' };
interface ActiveCheck { taskId: TaskId; checkerId: Seat['id']; script: string; filter?: string; abort: AbortController; done: Promise<void>; }
const checkKey = (assignmentId: AssignmentId, checkerId: Seat['id'], round: number) => `${assignmentId}:${checkerId}:${round}`;

export class ReviewChecks {
  private readonly active = new Map<string, ActiveCheck>();
  constructor(private readonly ctx: OrchestratorContext) {}

  isRunningFor(assignmentId: AssignmentId, checkerId: Seat['id'], round: number): boolean { return this.active.has(checkKey(assignmentId, checkerId, round)); }
  hasRunning(taskId: TaskId): boolean { return [...this.active.values()].some((c) => c.taskId === taskId); }

  async cancel(taskId?: TaskId, checkerId?: Seat['id']): Promise<void> {
    const checks = [...this.active.values()].filter((c) => (!taskId || c.taskId === taskId) && (!checkerId || c.checkerId === checkerId));
    for (const c of checks) c.abort.abort();
    await Promise.allSettled(checks.map(({ done }) => done));
  }

  async request(taskId: TaskId, checker: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    if (typeof args.assignmentId !== 'string' || !args.assignmentId || !Number.isSafeInteger(args.round) || typeof args.reviewedSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(args.reviewedSha))
      throw new KernelError('bad_request', '请按 Git 提审记录提供 assignmentId、round 和完整 reviewedSha');
    const assignment = store.getAssignment(taskId, args.assignmentId as AssignmentId);
    if (!assignment || assignment.seatId === checker.id || !assignment.checkerSeatIds.includes(checker.id)) throw new KernelError('bad_request', '只有本轮指定审查人可以复跑检查');
    if (assignment.deliverySha !== args.reviewedSha || assignment.reviewRound !== args.round) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
    const sha = args.reviewedSha;
    this.assertCurrent(assignment, checker);
    const review = store.reviewRoundEvents(taskId, assignment.id, assignment.reviewRound).find((e) => e.kind === 'review_request' && (e.payload as { deliverySha?: string })?.deliverySha === sha);
    const repo = store.taskExt(taskId).repoRoot ?? store.worktreeAnyState(taskId, assignment.seatId)?.repoRoot;
    if (!repo || !review) throw new KernelError('conflict', '找不到本轮提审的 Git 仓库或提交记录');
    if (args.script !== undefined && (typeof args.script !== 'string' || !isProjectCheckName(args.script))) throw new KernelError('bad_request', '请提供项目检查脚本名，例如 test 或 lint，无需带 npm run 或参数');
    const rawFilter = args.filter;
    let filter: string | undefined;
    if (rawFilter !== undefined) {
      if (typeof rawFilter !== 'string' || !isSafeReviewCheckFilter(rawFilter)) {
        throw new KernelError('bad_request', 'filter 参数仅支持安全的测试文件路径或过滤模式（不可含命令、选项标志或路径穿越）');
      }
      if (args.script === undefined) throw new KernelError('bad_request', '使用 filter 参数时请同时指定 script 检查脚本名');
      filter = rawFilter.trim();
    }
    const scripts = await this.listScripts(repo, sha);
    this.assertCurrent(assignment, checker);
    if (args.script === undefined) return { status: 'available_scripts', scripts };
    const script = args.script as string;
    if (!scripts.includes(script)) throw new KernelError('bad_request', '本次提交没有配置此检查脚本');
    const key = checkKey(assignment.id, checker.id, assignment.reviewRound);
    const running = this.active.get(key);
    if (running) return { status: 'running', script: running.script, ...(running.filter ? { filter: running.filter } : {}), requested: false, reviewSeq: review.seq };
    if (process.platform !== 'darwin') throw new KernelError('conflict', '审查复跑需要 macOS 沙箱');
    const abort = new AbortController();
    const done = this.run(assignment, checker, repo, sha, script, filter, review.seq, abort.signal)
      .finally(() => this.active.delete(key))
      .then((event) => { if (!event || this.ctx.isClosed()) return; this.ctx.emit('board/appended', { event }); if (event.to.length > 0) this.ctx.drainQueue(); })
      .catch((error: unknown) => { console.error('审查复跑结果记录失败', error); });
    this.active.set(key, { taskId, checkerId: checker.id, script, ...(filter ? { filter } : {}), abort, done });
    return { status: 'running', script, ...(filter ? { filter } : {}), requested: true, reviewSeq: review.seq };
  }

  private isCurrent(assignment: Assignment, checker: Seat): boolean {
    const { store } = this.ctx, task = store.getTask(assignment.taskId), cur = store.getAssignment(assignment.taskId, assignment.id);
    return !this.ctx.isClosed() && !!task && task.status !== 'archived' && task.status !== 'completed' &&
      store.getSeat(assignment.taskId, checker.id)?.lifecycle === 'active' &&
      cur?.state === 'in_review' && cur.reviewRound === assignment.reviewRound && cur.deliverySha === assignment.deliverySha &&
      cur.checkerSeatIds.includes(checker.id) && !store.verdicts(assignment.taskId, assignment.id, assignment.reviewRound).some((v) => v.checkerSeatId === checker.id);
  }

  private assertCurrent(assignment: Assignment, checker: Seat): void {
    if (!this.isCurrent(assignment, checker)) throw new KernelError('conflict', '当前提审已关闭，或你已给出本轮结论');
    if (this.ctx.isSeatInOpenBrainstorm(assignment.taskId, checker.id)) throw new KernelError('conflict', '盲写进行中，结束后可复跑审查检查');
  }

  private async listScripts(repo: string, sha: string): Promise<string[]> {
    const result = await gitExec(repo, ['show', `${sha}:package.json`]);
    if (result.code !== 0) return [];
    try {
      const { scripts } = JSON.parse(result.stdout) as { scripts?: Record<string, unknown> };
      return Object.entries(scripts ?? {}).filter(([n, b]) => isProjectCheckName(n) && typeof b === 'string' && b.trim().length > 0).map(([n]) => n).sort();
    } catch { return []; }
  }

  private async run(assignment: Assignment, checker: Seat, repo: string, sha: string, script: string, filter: string | undefined, reviewSeq: BoardSeq, signal: AbortSignal): Promise<BoardEvent | undefined> {
    const { ctx } = this, { store } = ctx;
    const result: ExtendedReviewCheckResult = await runReviewCheck(repo, sha, script, signal, (source, target) => ctx.worktrees.cloneDependencies(source, target), filter)
      .catch((error: Error): ExtendedReviewCheckResult => ({ status: 'unavailable', command: filter ? `npm run ${script} -- ${filter}` : `npm run ${script}`, exitCode: null, output: error.message }));
    if (signal.aborted || ctx.isClosed()) return;
    const { taskId, id: assignmentId, reviewRound: round } = assignment;
    const current = this.isCurrent(assignment, checker);
    const exit = result.exitCode === null ? '' : `，退出码 ${result.exitCode}`;
    const sandboxTag = result.sandboxLimited ? '（检测到沙箱环境限制，非代码回归）' : '';
    return store.tx(() => {
      const recorded = store.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' }, refs: [reviewSeq], createdAt: ctx.now(),
        body: `@${checker.handle} 复跑 ${formatCommitRef(sha)} 的 ${result.command}，${STATUS_LABEL[result.status]}${exit}${sandboxTag}。${result.output ? `\n\n${result.output}` : ''}`,
        payload: { type: 'review_check_result', assignmentId, round, deliverySha: sha, checkerSeatId: checker.id, result } satisfies ReviewCheckResultPayload,
      });
      if (current) store.insertDelivery(taskId, recorded.seq, checker.id, 'handoff');
      return store.getEvent(taskId, recorded.seq)!;
    });
  }
}
