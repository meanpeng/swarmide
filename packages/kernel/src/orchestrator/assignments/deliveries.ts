import { collectReviewBlockers } from './review';
import {
  type AbsPath,
  type Assignment,
  type AssignmentId,
  type DeliveryDiffFile,
  type DeliveryDiffResult,
  type DeliverySummary,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import { contextPaths } from '../../util/context-paths';
import { KernelError } from '../../errors';
import { readDiffStats } from '../../worktree/diff-stats';
import { gitExec } from '../../worktree/git';
import { requireTask, SHA_RE } from '../context';

const MAX_FILE_PATCH_BYTES = 200_000;
const MAX_TOTAL_PATCH_BYTES = 1_500_000;

interface DeliveryEvidence {
  sha: string;
  diffStats: DeliverySummary['diffStats'];
  mergeStatus: 'accepted' | 'merge_unknown' | 'merged';
}

type ListedAssignment = Assignment & { state: Exclude<Assignment['state'], 'cancelled'> };
const isListed = (assignment: Assignment): assignment is ListedAssignment => assignment.state !== 'cancelled';

type DeliveryIdentity = Pick<Assignment, 'taskId' | 'seatId' | 'createdAt'> & { id?: AssignmentId };
type Resolved =
  | { ok: true; repoRoot: AbsPath; baseSha: string; headSha: string }
  | { ok: false; reason: Extract<DeliveryDiffResult, { ok: false }>['reason']; message: string };

export class DeliveryReader {
  constructor(private readonly store: Store) {}

  async list(taskId: TaskId, summaryOnly = false): Promise<DeliverySummary[]> {
    requireTask(this.store, taskId);
    const assignments = this.store.workflow.assignmentsOf(taskId).filter(isListed);
    if (summaryOnly) return this.summarize(taskId, assignments, new Map());

    const evidence = new Map<AssignmentId, DeliveryEvidence>();
    const target = this.store.tasks.taskExt(taskId).targetBranch;
    const assignBases = this.assignBaseShas(taskId);
    for (const a of assignments) {
      const resolved = await this.resolve(taskId, a, assignments, false, assignBases);
      if (!resolved.ok) continue;
      const diffStats = await readDiffStats(resolved.repoRoot, resolved.baseSha, resolved.headSha);
      const mergeStatus = a.state === 'accepted' ? await this.targetStatus(resolved.repoRoot, resolved.headSha, target) : 'merge_unknown';
      evidence.set(a.id, { sha: resolved.headSha, diffStats, mergeStatus });
    }
    // Git I/O can span a review update, a new delivery, or a cancellation. Build the rows from the latest workflow.
    const current = this.store.workflow.assignmentsOf(taskId).filter(isListed);
    if (target !== this.store.tasks.taskExt(taskId).targetBranch) {
      for (const detail of evidence.values()) detail.mergeStatus = 'merge_unknown';
    }
    return this.summarize(taskId, current, evidence);
  }

  private summarize(
    taskId: TaskId,
    assignments: readonly ListedAssignment[],
    evidence: ReadonlyMap<AssignmentId, DeliveryEvidence>,
  ): DeliverySummary[] {
    const handles = new Map(this.store.tasks.listSeats(taskId).map((seat) => [seat.id, seat.handle]));
    const handle = (id: SeatId) => handles.get(id) ?? '已离岗成员';
    return assignments.map((a) => {
      const verdicts = this.store.workflow.verdicts(taskId, a.id);
      const current = verdicts.filter((v) => v.round === a.reviewRound && v.reviewedSha === a.deliverySha);
      const last =
        (a.state === 'changes_requested' || a.state === 'arbitrating' || a.state === 'needs_user'
          ? current.filter((v) => v.verdict === 'changes_requested').at(-1)
          : current.at(-1)) ??
        verdicts.at(-1) ??
        null;
      const detail = evidence.get(a.id);
      const matching = detail?.sha === a.deliverySha ? detail : undefined;
      return {
        assignmentId: a.id,
        taskId,
        authorSeatId: a.seatId,
        authorHandle: handle(a.seatId),
        checkerSeatIds: a.checkerSeatIds,
        checkerHandles: a.checkerSeatIds.map(handle),
        title: a.title,
        status: a.state === 'accepted' ? (matching?.mergeStatus ?? 'merge_unknown') : a.state,
        reviewRound: a.reviewRound,
        deliverySha: a.deliverySha,
        diffStats: matching?.diffStats ?? null,
        latestVerdict: last
          ? {
              verdict: last.verdict,
              round: last.round,
              checkerSeatId: last.checkerSeatId,
              checkerHandle: handle(last.checkerSeatId),
              reviewedSha: last.reviewedSha,
              blockers: last.blockers,
              suggestions: last.suggestions,
              createdAt: last.createdAt,
            }
          : null,
        blockers: collectReviewBlockers(current),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      };
    });
  }

  async diff(taskId: TaskId, assignmentId: AssignmentId): Promise<DeliveryDiffResult> {
    const a = this.store.workflow.getAssignment(taskId, assignmentId);
    if (!a) throw new KernelError('not_found', `assignment ${assignmentId} not found`);
    const r = await this.resolve(taskId, a, this.store.workflow.assignmentsOf(taskId));
    if (!r.ok) return { ok: false, assignmentId, reason: r.reason, message: r.message };
    const res = await gitExec(r.repoRoot, ['diff', '--no-color', '--no-ext-diff', '--find-renames', r.baseSha, r.headSha], 60_000);
    if (res.code !== 0)
      return {
        ok: false,
        assignmentId,
        reason: 'git_failed',
        message: `读取交付差异失败：${(res.stderr || res.stdout).trim().slice(0, 300) || 'git diff 异常退出'}`,
      };
    return { ok: true, assignmentId, baseSha: r.baseSha, headSha: r.headSha, ...splitUnifiedDiff(res.stdout) };
  }

  candidateRange(assignment: DeliveryIdentity, deliverySha: string): Promise<Resolved> {
    return this.resolve(assignment.taskId, { ...assignment, deliverySha }, this.store.workflow.assignmentsOf(assignment.taskId), true);
  }

  async candidateContext(
    identity: DeliveryIdentity,
    deliverySha: string,
  ): Promise<{ baseSha?: string; changedPaths?: { paths: string[]; total: number }; diffStat?: string }> {
    const range = await this.candidateRange(identity, deliverySha);
    if (!range.ok) return {};
    const { repoRoot, baseSha, headSha } = range;
    const [names, stat] = await Promise.all([
      gitExec(repoRoot, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', baseSha, headSha, '--'], 15_000, {
        maxBuffer: 512 * 1024,
      }),
      gitExec(repoRoot, ['diff', '--no-color', '--no-ext-diff', '--stat', baseSha, headSha], 15_000, {
        maxBuffer: 512 * 1024,
      }),
    ]);
    return {
      baseSha,
      ...(names.code === 0 ? { changedPaths: contextPaths(names.stdout.split('\0')) } : {}),
      ...(stat.code === 0 ? { diffStat: stat.stdout.trim() } : {}),
    };
  }

  private assignBaseShas(taskId: TaskId): Map<AssignmentId, string> {
    const map = new Map<AssignmentId, string>();
    for (const event of this.store.execution.kernelEventsOfType(taskId, 'assign')) {
      const id = event.payload.assignmentId;
      const sha = event.payload.baseSha;
      if (typeof id === 'string' && typeof sha === 'string' && SHA_RE.test(sha)) {
        map.set(id as AssignmentId, sha);
      }
    }
    return map;
  }

  private async resolve(
    taskId: TaskId,
    a: DeliveryIdentity & Pick<Assignment, 'deliverySha'>,
    all: Assignment[],
    allowEmptyRange = false,
    assignBases?: ReadonlyMap<AssignmentId, string>,
  ): Promise<Resolved> {
    const ext = this.store.tasks.taskExt(taskId),
      task = this.store.tasks.getTask(taskId),
      seatWt = this.store.runtime.worktreeAnyState(taskId, a.seatId);
    const repoRoot = ext.repoRoot ?? seatWt?.repoRoot ?? this.store.runtime.worktreeAnyState(taskId, null)?.repoRoot ?? null;
    if (ext.nonGit || !repoRoot) return { ok: false, reason: 'not_git', message: '该任务的目录不是 Git 仓库，没有可展示的代码差异' };
    if (!a.deliverySha || !SHA_RE.test(a.deliverySha))
      return { ok: false, reason: 'no_commit', message: '这项交付还没有产生提交（成员尚未提审，或目录当时没有可提交的改动）' };
    const headSha = a.deliverySha;
    if (!(await this.commitExists(repoRoot, headSha)))
      return { ok: false, reason: 'commit_missing', message: '交付提交已不在仓库中（分支被清理或仓库被重写），无法还原差异' };
    const assignBaseSha = a.id ? (assignBases ?? this.assignBaseShas(taskId)).get(a.id) : undefined;
    if (assignBaseSha && SHA_RE.test(assignBaseSha)) {
      if (assignBaseSha === headSha) return { ok: true, repoRoot, baseSha: assignBaseSha, headSha };
      if (
        (await this.commitExists(repoRoot, assignBaseSha)) &&
        (await gitExec(repoRoot, ['merge-base', '--is-ancestor', assignBaseSha, headSha])).code === 0
      ) {
        return { ok: true, repoRoot, baseSha: assignBaseSha, headSha };
      }
    }
    const prev = all
      .filter((x) => x.seatId === a.seatId && x.id !== a.id && x.createdAt <= a.createdAt && x.deliverySha && SHA_RE.test(x.deliverySha))
      .at(-1);
    const candidates = [...new Set([prev?.deliverySha, seatWt?.baseSha, task?.baseSha].filter((x): x is string => !!x && SHA_RE.test(x)))];
    for (const c of candidates) {
      if (c === headSha) {
        if (allowEmptyRange) return { ok: true, repoRoot, baseSha: c, headSha };
        continue;
      }
      if ((await this.commitExists(repoRoot, c)) && (await gitExec(repoRoot, ['merge-base', '--is-ancestor', c, headSha])).code === 0)
        return { ok: true, repoRoot, baseSha: c, headSha };
    }
    const parent = await gitExec(repoRoot, ['rev-parse', '--verify', '--quiet', `${headSha}^1`]);
    const parentSha = parent.stdout.trim();
    if (parent.code === 0 && SHA_RE.test(parentSha)) return { ok: true, repoRoot, baseSha: parentSha, headSha };
    return { ok: false, reason: 'no_base', message: '找不到这项交付的对比基线（仓库里没有它的起点提交）' };
  }

  private async commitExists(repoRoot: AbsPath, sha: string): Promise<boolean> {
    return (await gitExec(repoRoot, ['cat-file', '-e', `${sha}^{commit}`])).code === 0;
  }

  private async targetStatus(repoRoot: AbsPath, sha: string, target: string | null): Promise<DeliveryEvidence['mergeStatus']> {
    if (!target) return 'merge_unknown';
    const result = await gitExec(repoRoot, ['merge-base', '--is-ancestor', sha, `refs/heads/${target}`]);
    if (result.code === 0) return 'merged';
    if (result.code === 1 && !result.interrupted) return 'accepted';
    return 'merge_unknown';
  }
}

export function splitUnifiedDiff(raw: string): { files: DeliveryDiffFile[]; truncated: boolean } {
  const files: DeliveryDiffFile[] = [];
  let shipped = 0,
    truncated = false;
  for (const part of raw.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '))) {
    const lines = part.split('\n');
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[0]!);
    const plus = lines.find((l) => l.startsWith('+++ ')),
      minus = lines.find((l) => l.startsWith('--- '));
    const path =
      plus && plus !== '+++ /dev/null'
        ? plus.replace(/^\+\+\+ (?:b\/)?/, '')
        : minus && minus !== '--- /dev/null'
          ? minus.replace(/^--- (?:a\/)?/, '')
          : (header?.[2] ?? '');
    const status: DeliveryDiffFile['status'] = lines.some((l) => l.startsWith('new file mode'))
      ? 'added'
      : lines.some((l) => l.startsWith('deleted file mode'))
        ? 'deleted'
        : lines.some((l) => l.startsWith('rename from '))
          ? 'renamed'
          : 'modified';
    const binary = lines.some((l) => l.startsWith('Binary files ') || l === 'GIT binary patch');
    let additions = 0,
      deletions = 0;
    const hunkStart = lines.findIndex((l) => l.startsWith('@@'));
    if (hunkStart >= 0)
      for (const l of lines.slice(hunkStart)) {
        if (l.startsWith('+')) additions++;
        else if (l.startsWith('-')) deletions++;
      }
    let unifiedDiff: string | null = binary ? null : part.replace(/\n$/, '');
    if (unifiedDiff !== null && (unifiedDiff.length > MAX_FILE_PATCH_BYTES || shipped + unifiedDiff.length > MAX_TOTAL_PATCH_BYTES)) {
      unifiedDiff = null;
      truncated = true;
    } else if (unifiedDiff !== null) shipped += unifiedDiff.length;
    files.push({ path: path || header?.[1] || '(unknown)', status, additions, deletions, unifiedDiff });
  }
  return { files, truncated };
}
