import type { Assignment, Seat, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { McpArgs } from '../../mcp/schemas';
import { gitExec } from '../../worktree/git';
import { SHA_RE, type OrchestratorContext } from '../context';

function reviewOutputSize(text: string) {
  return { totalBytes: Buffer.byteLength(text), totalLines: text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n')) };
}

export class ReviewChecks {
  constructor(private readonly ctx: OrchestratorContext) {}

  async request(taskId: TaskId, checker: Seat, args: McpArgs<'read_review_candidate'>) {
    const { store } = this.ctx;
    if (!args.assignmentId || !SHA_RE.test(args.reviewedSha))
      throw new KernelError('bad_request', '请按 Git 提审记录提供 assignmentId、round 和完整 reviewedSha');
    const assignment = store.workflow.getAssignment(taskId, args.assignmentId);
    if (!assignment || assignment.seatId === checker.id || !assignment.checkerSeatIds.includes(checker.id))
      throw new KernelError('bad_request', '只有本轮指定审查人可以查看候选');
    if (assignment.deliverySha !== args.reviewedSha || assignment.reviewRound !== args.round)
      throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
    const sha = args.reviewedSha;
    this.assertCurrent(assignment, checker);
    const review = store.board
      .reviewRoundEvents(taskId, assignment.id, assignment.reviewRound)
      .find((e) => e.kind === 'review_request' && (e.payload as { deliverySha?: string })?.deliverySha === sha);
    const authorTree = store.runtime.worktreeAnyState(taskId, assignment.seatId);
    const repo = store.tasks.taskExt(taskId).repoRoot ?? authorTree?.repoRoot;
    if (!repo || !review) throw new KernelError('conflict', '找不到本轮提审的 Git 仓库或提交记录');
    const { diffPath: rawDiffPath, readPath: rawReadPath } = args;
    const reviewBase =
      (typeof (review.payload as { baseSha?: unknown } | null)?.baseSha === 'string'
        ? (review.payload as { baseSha: string }).baseSha
        : null) ??
      authorTree?.baseSha ??
      store.tasks.getTask(taskId)?.baseSha ??
      null;
    if (rawReadPath !== undefined && rawDiffPath !== undefined) throw new KernelError('bad_request', '请只提供 readPath 或 diffPath');
    if (rawReadPath !== undefined) {
      if (!rawReadPath.trim()) {
        throw new KernelError('bad_request', 'readPath 必须为有效的仓库内相对文件路径');
      }
      const target = rawReadPath.trim();
      if (target.startsWith('-') || target.startsWith('/') || target.includes('\0') || target.split(/[\\/]/).includes('..')) {
        throw new KernelError('bad_request', 'readPath 仅支持仓库内安全相对路径');
      }
      const entry = await gitExec(repo, ['--literal-pathspecs', 'ls-tree', '-z', sha, '--', target]);
      if (entry.code !== 0 || !/^100(?:644|755) blob /.test(entry.stdout)) {
        throw new KernelError('not_found', `提交 ${sha.slice(0, 10)} 中不存在文件 ${target}`);
      }
      const res = await gitExec(repo, ['show', '--no-textconv', `${sha}:${target}`]);
      if (res.code !== 0) throw new KernelError('conflict', `读取提交文件失败：${(res.stderr || res.stdout).trim().slice(0, 200)}`);
      this.assertCurrent(assignment, checker);
      const numbered = res.stdout
        ? res.stdout
            .replace(/\r?\n$/, '')
            .split(/\r?\n/)
            .map((line, i) => `${i + 1}: ${line}`)
            .join('\n')
        : '';
      const MAX_FILE = 16000;
      const truncated = numbered.length > MAX_FILE;
      return {
        status: 'file',
        reviewedSha: sha,
        worktreePath: authorTree?.path ?? null,
        readPath: target,
        content: truncated ? `${numbered.slice(0, MAX_FILE)}\n…（已截断，共 ${numbered.length} 字符）` : numbered,
        truncated,
        ...(truncated ? reviewOutputSize(res.stdout) : {}),
      };
    }
    if (rawDiffPath !== undefined) {
      if (!rawDiffPath.trim()) {
        throw new KernelError('bad_request', 'diffPath 必须为 "*" 或有效的相对文件路径');
      }
      const target = rawDiffPath.trim();
      const isAll = target === '*';
      if (!isAll && (target.startsWith('-') || target.startsWith('/') || target.includes('\0') || target.split(/[\\/]/).includes('..'))) {
        throw new KernelError('bad_request', 'diffPath 仅支持仓库内安全相对路径或 "*"');
      }
      const range = reviewBase && SHA_RE.test(reviewBase) ? `${reviewBase}..${sha}` : null;
      const diffArgs = range
        ? ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', range, ...(isAll ? [] : ['--', target])]
        : [
            '--literal-pathspecs',
            'show',
            '--no-color',
            '--no-ext-diff',
            '--no-textconv',
            '--format=',
            sha,
            ...(isAll ? [] : ['--', target]),
          ];
      const res = await gitExec(repo, diffArgs);
      if (res.code !== 0) throw new KernelError('conflict', `读取提交差异失败：${(res.stderr || res.stdout).trim().slice(0, 200)}`);
      this.assertCurrent(assignment, checker);
      const MAX_DIFF = 16000;
      const raw = res.stdout;
      const truncated = raw.length > MAX_DIFF;
      return {
        status: 'diff',
        reviewedSha: sha,
        baseSha: reviewBase,
        worktreePath: authorTree?.path ?? null,
        diffPath: target,
        diff: truncated ? `${raw.slice(0, MAX_DIFF)}\n…（已截断，共 ${raw.length} 字符；请传具体文件路径查看单文件 diff）` : raw,
        truncated,
        ...(truncated ? reviewOutputSize(raw) : {}),
      };
    }
    return { status: 'candidate', reviewedSha: sha, baseSha: reviewBase, worktreePath: authorTree?.path ?? null };
  }

  private isCurrent(assignment: Assignment, checker: Seat): boolean {
    const { store } = this.ctx,
      task = store.tasks.getTask(assignment.taskId),
      cur = store.workflow.getAssignment(assignment.taskId, assignment.id);
    return (
      !this.ctx.isClosed() &&
      !!task &&
      task.status !== 'archived' &&
      task.status !== 'completed' &&
      store.tasks.getSeat(assignment.taskId, checker.id)?.lifecycle === 'active' &&
      cur?.state === 'in_review' &&
      cur.reviewRound === assignment.reviewRound &&
      cur.deliverySha === assignment.deliverySha &&
      cur.checkerSeatIds.includes(checker.id) &&
      !store.workflow.verdicts(assignment.taskId, assignment.id, assignment.reviewRound).some((v) => v.checkerSeatId === checker.id)
    );
  }

  private assertCurrent(assignment: Assignment, checker: Seat): void {
    if (!this.isCurrent(assignment, checker)) throw new KernelError('conflict', '当前提审已关闭，或你已给出本轮结论');
  }
}
