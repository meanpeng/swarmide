import path from 'node:path';
import {
  formatCommitRef, type Assignment, type AssignmentId, type BoardRecord, type BoardSeq,
  type ReviewCheckResult, type ReviewCheckResultPayload, type Seat, type TaskId,
} from '@swarmide/shared';
import type { BackgroundChecks } from './background-checks';
import { KernelError } from '../../errors';
import { gitExec } from '../../worktree/git';
import { SHA_RE, type OrchestratorContext } from '../context';
import { isProjectCheckName } from './project-scripts';
import {
  isSafeReviewCheckFilter, isSafeReviewCheckWorkspace, reviewCheckCommand, runReviewCheck, type ExtendedReviewCheckResult,
} from './review-check-runner';

export const REVIEW_CHECK_STATUS_LABEL: Record<ReviewCheckResult['status'], string> = { passed: '通过', failed: '失败', unavailable: '未能执行', timed_out: '超时' };
export const REVIEW_CHECK_WAIT_NOTE = '请立即结束当前回合，勿轮询 board_read。补测完成后 review_check_result 会自动唤醒你。';
interface CheckSelection { script: string; workspace?: string; filter?: string; }
interface WorkspaceChecks { name: string; dir: string; scripts: string[]; }

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function readCheckManifest(repo: string, sha: string, file: string): Promise<Record<string, unknown> | undefined> {
  const entry = await gitExec(repo, ['ls-tree', '-z', sha, '--', file]);
  if (entry.code !== 0 || !/^100(?:644|755) blob /.test(entry.stdout)) return;
  const result = await gitExec(repo, ['show', `${sha}:${file}`]);
  if (result.code !== 0) return;
  try { return jsonObject(JSON.parse(result.stdout)); } catch { return; }
}

function checksIn(manifest: Record<string, unknown> | undefined): string[] {
  return Object.entries(jsonObject(manifest?.scripts) ?? {})
    .filter(([name, body]) => isProjectCheckName(name) && typeof body === 'string' && body.trim())
    .map(([name]) => name).sort();
}

async function workspaceChecks(repo: string, sha: string, declarations: unknown): Promise<WorkspaceChecks[]> {
  const patterns = Array.isArray(declarations) ? declarations : jsonObject(declarations)?.packages;
  if (!Array.isArray(patterns)) return [];
  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue;
    const normalized = pattern.replace(/^\.\//, '').replace(/\/$/, '');
    const glob = normalized.endsWith('/*');
    const dir = glob ? normalized.slice(0, -2) : normalized;
    if (!isSafeReviewCheckWorkspace(dir) || dir.split('/').includes('node_modules')) continue;
    if (!glob) {
      dirs.add(dir);
      continue;
    }
    const children = await gitExec(repo, ['ls-tree', '-z', `${sha}:${dir}`]);
    if (children.code !== 0) continue;
    for (const entry of children.stdout.split('\0')) {
      const child = entry.slice(entry.indexOf('\t') + 1);
      if (entry.startsWith('040000 tree ') && child !== 'node_modules' && isSafeReviewCheckWorkspace(child)) dirs.add(`${dir}/${child}`);
    }
  }
  const workspaces: WorkspaceChecks[] = [];
  for (const dir of [...dirs].sort()) {
    const manifest = await readCheckManifest(repo, sha, `${dir}/package.json`);
    const name = manifest?.name;
    if (typeof name === 'string' && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && isSafeReviewCheckWorkspace(name)) {
      workspaces.push({ name, dir, scripts: checksIn(manifest) });
    }
  }
  return workspaces;
}

function npmWorkspaceSelector(workspace: WorkspaceChecks, workspaces: WorkspaceChecks[]): string {
  // npm also interprets a workspace argument as a directory or its immediate children's parent.
  const selector = [workspace.name, workspace.dir].find((value) => workspaces.every((other) =>
    other === workspace || (other.name !== value && other.dir !== value && path.posix.dirname(other.dir) !== value)));
  if (!selector) throw new KernelError('bad_request', 'npm 无法唯一选中此 workspace');
  return selector;
}

export class ReviewChecks {
  constructor(private readonly ctx: OrchestratorContext, private readonly checks: BackgroundChecks) {}

  async request(taskId: TaskId, checker: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    if (typeof args.assignmentId !== 'string' || !args.assignmentId || !Number.isSafeInteger(args.round) || typeof args.reviewedSha !== 'string' || !SHA_RE.test(args.reviewedSha))
      throw new KernelError('bad_request', '请按 Git 提审记录提供 assignmentId、round 和完整 reviewedSha');
    const assignment = store.workflow.getAssignment(taskId, args.assignmentId as AssignmentId);
    if (!assignment || assignment.seatId === checker.id || !assignment.checkerSeatIds.includes(checker.id)) throw new KernelError('bad_request', '只有本轮指定审查人可以复跑检查');
    if (assignment.deliverySha !== args.reviewedSha || assignment.reviewRound !== args.round) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
    const sha = args.reviewedSha;
    this.assertCurrent(assignment, checker);
    const review = store.board.reviewRoundEvents(taskId, assignment.id, assignment.reviewRound).find((e) => e.kind === 'review_request' && (e.payload as { deliverySha?: string })?.deliverySha === sha);
    const authorTree = store.runtime.worktreeAnyState(taskId, assignment.seatId);
    const repo = store.tasks.taskExt(taskId).repoRoot ?? authorTree?.repoRoot;
    if (!repo || !review) throw new KernelError('conflict', '找不到本轮提审的 Git 仓库或提交记录');
    const { script, workspace: workspaceArg, filter: rawFilter } = args;
    if (script !== undefined && (typeof script !== 'string' || !isProjectCheckName(script))) throw new KernelError('bad_request', '请提供项目检查脚本名，例如 test 或 lint，无需带 npm run 或参数');
    if (workspaceArg !== undefined && (typeof workspaceArg !== 'string' || workspaceArg.length > 100 || !isSafeReviewCheckWorkspace(workspaceArg))) {
      throw new KernelError('bad_request', 'workspace 参数仅支持安全的 npm workspace 包名或相对目录');
    }
    let filter: string | undefined;
    if (rawFilter !== undefined) {
      if (typeof rawFilter !== 'string' || !isSafeReviewCheckFilter(rawFilter)) {
        throw new KernelError('bad_request', 'filter 参数仅支持安全的测试文件路径或过滤模式（不可含命令、选项标志或路径穿越）');
      }
      if (script === undefined) throw new KernelError('bad_request', '使用 filter 参数时请同时指定 script 检查脚本名');
      filter = rawFilter.trim();
    }
    const manifest = await readCheckManifest(repo, sha, 'package.json');
    const workspaces = script === undefined || workspaceArg !== undefined ? await workspaceChecks(repo, sha, manifest?.workspaces) : [];
    this.assertCurrent(assignment, checker);
    const matches = workspaces.filter(({ name, dir }) => name === workspaceArg || dir === workspaceArg);
    const [workspace] = matches;
    if (workspaceArg !== undefined && (!workspace || matches.length !== 1 || workspaces.some((other) => other !== workspace && other.name === workspace.name))) {
      throw new KernelError('bad_request', '本次提交没有唯一匹配的 workspace');
    }
    const scripts = workspace?.scripts ?? checksIn(manifest);
    if (script === undefined) {
      if (workspace) return { status: 'available_scripts', workspace: workspace.name, scripts };
      const available = workspaces.filter((entry) => entry.scripts.length > 0);
      return { status: 'available_scripts', scripts, ...(available.length ? { workspaces: available } : {}) };
    }
    if (!scripts.includes(script)) throw new KernelError('bad_request', '本次提交没有配置此检查脚本');
    const selection: CheckSelection = {
      script,
      ...(workspace ? { workspace: npmWorkspaceSelector(workspace, workspaces) } : {}),
      ...(filter ? { filter } : {}),
    };
    const running = this.checks.review(assignment.id, checker.id, assignment.reviewRound);
    if (running) return { status: 'running', ...running, requested: false, reviewSeq: review.seq, note: REVIEW_CHECK_WAIT_NOTE };
    if (process.platform !== 'darwin') throw new KernelError('conflict', '审查复跑需要 macOS 沙箱');
    const integration = store.runtime.worktree(taskId, null);
    const depSources = [...new Set([repo, integration?.path, authorTree?.path].filter((dir): dir is string => dir !== undefined))];
    void this.checks.run({ kind: 'review', taskId, seatId: checker.id, assignmentId: assignment.id, round: assignment.reviewRound, selection },
      (signal) => this.run(assignment, checker, repo, sha, selection, depSources, review.seq, signal))
      .then((event) => { if (!event || this.ctx.isClosed()) return; this.ctx.emit('board/appended', { event }); if (event.to.length > 0) this.ctx.drainQueue(); })
      .catch((error: unknown) => { console.error('审查复跑结果记录失败', error); });
    return { status: 'running', ...selection, requested: true, reviewSeq: review.seq, note: REVIEW_CHECK_WAIT_NOTE };
  }

  private isCurrent(assignment: Assignment, checker: Seat): boolean {
    const { store } = this.ctx, task = store.tasks.getTask(assignment.taskId), cur = store.workflow.getAssignment(assignment.taskId, assignment.id);
    return !this.ctx.isClosed() && !!task && task.status !== 'archived' && task.status !== 'completed' &&
      store.tasks.getSeat(assignment.taskId, checker.id)?.lifecycle === 'active' &&
      cur?.state === 'in_review' && cur.reviewRound === assignment.reviewRound && cur.deliverySha === assignment.deliverySha &&
      cur.checkerSeatIds.includes(checker.id) && !store.workflow.verdicts(assignment.taskId, assignment.id, assignment.reviewRound).some((v) => v.checkerSeatId === checker.id);
  }

  private assertCurrent(assignment: Assignment, checker: Seat): void {
    if (!this.isCurrent(assignment, checker)) throw new KernelError('conflict', '当前提审已关闭，或你已给出本轮结论');
  }

  private async run(assignment: Assignment, checker: Seat, repo: string, sha: string, { script, ...selection }: CheckSelection, depSources: string[], reviewSeq: BoardSeq, signal: AbortSignal): Promise<BoardRecord | undefined> {
    const { ctx } = this, { store } = ctx;
    const result: ExtendedReviewCheckResult = await runReviewCheck(repo, sha, script, signal, (source, target) => ctx.worktrees.cloneDependencies(source, target), { ...selection, depSources })
      .catch((error: Error): ExtendedReviewCheckResult => ({ status: 'unavailable', command: reviewCheckCommand(script, selection), exitCode: null, output: error.message }));
    if (signal.aborted || ctx.isClosed()) return;
    const { taskId, id: assignmentId, reviewRound: round } = assignment;
    const current = this.isCurrent(assignment, checker);
    const exit = result.exitCode === null ? '' : `，退出码 ${result.exitCode}`;
    const sandboxTag = result.sandboxLimited ? '（检测到沙箱环境限制，非代码回归）' : '';
    return store.tx(() => {
      const recorded = store.board.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' }, refs: [reviewSeq], createdAt: ctx.now(),
        body: `@${checker.handle} 复跑 ${formatCommitRef(sha)} 的 ${result.command}，${REVIEW_CHECK_STATUS_LABEL[result.status]}${exit}${sandboxTag}。${result.output ? `\n\n${result.output}` : ''}`,
        payload: { type: 'review_check_result', assignmentId, round, deliverySha: sha, checkerSeatId: checker.id, result } satisfies ReviewCheckResultPayload,
      });
      if (current) store.board.insertDelivery(taskId, recorded.seq, checker.id, 'handoff');
      return store.board.getEvent(taskId, recorded.seq)!;
    });
  }
}
