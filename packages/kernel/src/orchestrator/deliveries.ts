import { collectReviewBlockers } from './review';
import {
  deliveryTitleFromBrief,
  type AbsPath, type Assignment, type AssignmentId, type DeliveryDiffFile, type DeliveryDiffResult,
  type DeliveryStatus, type DeliverySummary, type SeatAssignmentBrief, type SeatId, type TaskId,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_FILE_PATCH_BYTES = 200_000;
const MAX_TOTAL_PATCH_BYTES = 1_500_000;
const OPEN_STATES = new Set<Assignment['state']>(['briefed', 'working', 'in_review', 'changes_requested', 'escalated']);

type Resolved = { ok: true; repoRoot: AbsPath; baseSha: string; headSha: string } | { ok: false; reason: Extract<DeliveryDiffResult, { ok: false }>['reason']; message: string };

export class DeliveryReader {
  constructor(private readonly store: Store) {}

  seatAssignments(taskId: TaskId): SeatAssignmentBrief[] {
    const latest = new Map<SeatId, Assignment>();
    for (const a of this.store.assignmentsOf(taskId)) if (OPEN_STATES.has(a.state)) latest.set(a.seatId, a);
    return [...latest.values()].map((a) => ({
      seatId: a.seatId, assignmentId: a.id, title: deliveryTitleFromBrief(a.brief), state: a.state, reviewRound: a.reviewRound, updatedAt: a.updatedAt,
    }));
  }

  async list(taskId: TaskId): Promise<DeliverySummary[]> {
    if (!this.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const assignments = this.store.assignmentsOf(taskId).filter((a) => a.state !== 'cancelled');
    const handle = (id: SeatId) => this.store.getSeat(taskId, id)?.handle ?? '已离岗成员';
    const out: DeliverySummary[] = [];
    for (const a of assignments) {
      const verdicts = this.store.verdicts(taskId, a.id);
      const current = verdicts.filter((v) => v.round === a.reviewRound && v.reviewedSha === a.deliverySha);
      const last = ((a.state === 'changes_requested' || a.state === 'escalated') ? current.filter((v) => v.verdict === 'changes_requested').at(-1) : current.at(-1)) ?? verdicts.at(-1) ?? null;
      const resolved = await this.resolve(taskId, a, assignments);
      let diffStat = '', merged = false;
      if (resolved.ok) {
        const stat = await gitExec(resolved.repoRoot, ['diff', '--shortstat', resolved.baseSha, resolved.headSha]);
        if (stat.code === 0) diffStat = stat.stdout.trim();
        if (a.state === 'accepted') merged = await this.inTarget(taskId, resolved.repoRoot, resolved.headSha);
      }
      const status: DeliveryStatus = a.state === 'accepted' ? (merged ? 'merged' : 'accepted') : a.state === 'briefed' || a.state === 'working' ? 'working' : (a.state as DeliveryStatus);
      out.push({
        assignmentId: a.id, taskId, authorSeatId: a.seatId, authorHandle: handle(a.seatId),
        checkerSeatIds: a.checkerSeatIds, checkerHandles: a.checkerSeatIds.map(handle),
        title: deliveryTitleFromBrief(a.brief), status, reviewRound: a.reviewRound, deliverySha: a.deliverySha, diffStat,
        latestVerdict: last ? { verdict: last.verdict, round: last.round, checkerSeatId: last.checkerSeatId, checkerHandle: handle(last.checkerSeatId), reviewedSha: last.reviewedSha, blockers: last.blockers, suggestions: last.suggestions, createdAt: last.createdAt } : null,
        blockers: collectReviewBlockers(current), createdAt: a.createdAt, updatedAt: a.updatedAt,
      });
    }
    return out;
  }

  async diff(taskId: TaskId, assignmentId: AssignmentId): Promise<DeliveryDiffResult> {
    const a = this.store.getAssignment(taskId, assignmentId);
    if (!a) throw new KernelError('not_found', `assignment ${assignmentId} not found`);
    const r = await this.resolve(taskId, a, this.store.assignmentsOf(taskId));
    if (!r.ok) return { ok: false, assignmentId, reason: r.reason, message: r.message };
    const res = await gitExec(r.repoRoot, ['diff', '--no-color', '--no-ext-diff', '--find-renames', r.baseSha, r.headSha], 60_000);
    if (res.code !== 0) return { ok: false, assignmentId, reason: 'git_failed', message: `读取交付差异失败：${(res.stderr || res.stdout).trim().slice(0, 300) || 'git diff 异常退出'}` };
    return { ok: true, assignmentId, baseSha: r.baseSha, headSha: r.headSha, ...splitUnifiedDiff(res.stdout) };
  }

  candidateRange(assignment: Assignment, deliverySha: string): Promise<Resolved> {
    return this.resolve(assignment.taskId, { ...assignment, deliverySha }, this.store.assignmentsOf(assignment.taskId), true);
  }

  private async resolve(taskId: TaskId, a: Assignment, all: Assignment[], allowEmptyRange = false): Promise<Resolved> {
    const ext = this.store.taskExt(taskId), task = this.store.getTask(taskId), seatWt = this.store.worktreeAnyState(taskId, a.seatId);
    const repoRoot = ext.repoRoot ?? seatWt?.repoRoot ?? this.store.worktreeAnyState(taskId, null)?.repoRoot ?? null;
    if (ext.nonGit || !repoRoot) return { ok: false, reason: 'not_git', message: '该任务的目录不是 Git 仓库，没有可展示的代码差异' };
    if (!a.deliverySha || !SHA_RE.test(a.deliverySha)) return { ok: false, reason: 'no_commit', message: '这项交付还没有产生提交（成员尚未提审，或目录当时没有可提交的改动）' };
    const headSha = a.deliverySha;
    if (!(await this.commitExists(repoRoot, headSha))) return { ok: false, reason: 'commit_missing', message: '交付提交已不在仓库中（分支被清理或仓库被重写），无法还原差异' };
    const prev = all.filter((x) => x.seatId === a.seatId && x.id !== a.id && x.createdAt <= a.createdAt && x.deliverySha && SHA_RE.test(x.deliverySha)).at(-1);
    for (const c of [prev?.deliverySha, seatWt?.baseSha, task?.baseSha].filter((x): x is string => !!x && SHA_RE.test(x))) {
      if (c === headSha) { if (allowEmptyRange) return { ok: true, repoRoot, baseSha: c, headSha }; continue; }
      if ((await this.commitExists(repoRoot, c)) && (await gitExec(repoRoot, ['merge-base', '--is-ancestor', c, headSha])).code === 0) return { ok: true, repoRoot, baseSha: c, headSha };
    }
    const parent = await gitExec(repoRoot, ['rev-parse', '--verify', '--quiet', `${headSha}^1`]);
    const parentSha = parent.stdout.trim();
    if (parent.code === 0 && SHA_RE.test(parentSha)) return { ok: true, repoRoot, baseSha: parentSha, headSha };
    return { ok: false, reason: 'no_base', message: '找不到这项交付的对比基线（仓库里没有它的起点提交）' };
  }

  private async commitExists(repoRoot: AbsPath, sha: string): Promise<boolean> {
    return (await gitExec(repoRoot, ['cat-file', '-e', `${sha}^{commit}`])).code === 0;
  }

  private async inTarget(taskId: TaskId, repoRoot: AbsPath, sha: string): Promise<boolean> {
    const target = this.store.taskExt(taskId).targetBranch;
    return !!target && (await gitExec(repoRoot, ['merge-base', '--is-ancestor', sha, `refs/heads/${target}`])).code === 0;
  }
}

export function splitUnifiedDiff(raw: string): { files: DeliveryDiffFile[]; truncated: boolean } {
  const files: DeliveryDiffFile[] = [];
  let shipped = 0, truncated = false;
  for (const part of raw.split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '))) {
    const lines = part.split('\n');
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(lines[0]!);
    const plus = lines.find((l) => l.startsWith('+++ ')), minus = lines.find((l) => l.startsWith('--- '));
    const path = plus && plus !== '+++ /dev/null' ? plus.replace(/^\+\+\+ (?:b\/)?/, '') : minus && minus !== '--- /dev/null' ? minus.replace(/^--- (?:a\/)?/, '') : (header?.[2] ?? '');
    const status: DeliveryDiffFile['status'] = lines.some((l) => l.startsWith('new file mode')) ? 'added' : lines.some((l) => l.startsWith('deleted file mode')) ? 'deleted' : lines.some((l) => l.startsWith('rename from ')) ? 'renamed' : 'modified';
    const binary = lines.some((l) => l.startsWith('Binary files ') || l === 'GIT binary patch');
    let additions = 0, deletions = 0;
    const hunkStart = lines.findIndex((l) => l.startsWith('@@'));
    if (hunkStart >= 0) for (const l of lines.slice(hunkStart)) { if (l.startsWith('+')) additions++; else if (l.startsWith('-')) deletions++; }
    let unifiedDiff: string | null = binary ? null : part.replace(/\n$/, '');
    if (unifiedDiff !== null && (unifiedDiff.length > MAX_FILE_PATCH_BYTES || shipped + unifiedDiff.length > MAX_TOTAL_PATCH_BYTES)) { unifiedDiff = null; truncated = true; }
    else if (unifiedDiff !== null) shipped += unifiedDiff.length;
    files.push({ path: path || header?.[1] || '(unknown)', status, additions, deletions, unifiedDiff });
  }
  return { files, truncated };
}
