import type {
  AbsPath,
  BackendKind,
  BoardSeq,
  ContextUsage,
  Effort,
  EngineSession,
  EngineSessionId,
  InputCacheUsage,
  ModelRef,
  Provenance,
  QuotaSnapshot,
  SeatId,
  TaskId,
  TokenRate,
  WorktreeInfo,
} from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

export type MergeIntentState = 'pending' | 'completed' | 'aborted' | 'needs_reconcile';

export interface MergeIntent {
  id: string;
  taskId: TaskId;
  repoRoot: AbsPath;
  targetBranch: string;
  targetRef: string;
  expectedTargetHead: string;
  candidateSha: string;
  integrationPath: AbsPath;
  stashSha: string | null;
  stashMessage: string | null;
  stashRestored: boolean;
  mergedSha: string | null;
  receiptSeq: BoardSeq | null;
  cleanupPending: boolean;
  state: MergeIntentState;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

const toMergeIntent = (r: Row): MergeIntent => ({
  id: String(r.id),
  taskId: r.task_id as TaskId,
  repoRoot: r.repo_root as AbsPath,
  targetBranch: String(r.target_branch),
  targetRef: String(r.target_ref),
  expectedTargetHead: String(r.expected_target_head),
  candidateSha: String(r.candidate_sha),
  integrationPath: r.integration_path as AbsPath,
  stashSha: r.stash_sha ?? null,
  stashMessage: r.stash_message ?? null,
  stashRestored: Number(r.stash_restored ?? 0) === 1,
  mergedSha: r.merged_sha ?? null,
  receiptSeq: r.receipt_seq == null ? null : (Number(r.receipt_seq) as BoardSeq),
  cleanupPending: Number(r.cleanup_pending ?? 0) === 1,
  state: r.state as MergeIntentState,
  note: r.note ?? null,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

export interface PendingWorktreeCleanup {
  worktreePath: AbsPath;
  taskId: TaskId;
  seatId: SeatId;
  repoRoot: AbsPath;
  branch: string;
  discardUnmergedWork: boolean;
  createdAt: number;
  lastError: string | null;
  lastAttemptAt: number | null;
}

const toPendingWorktreeCleanup = (r: Row): PendingWorktreeCleanup => ({
  worktreePath: r.worktree_path,
  taskId: r.task_id,
  seatId: r.seat_id,
  repoRoot: r.repo_root,
  branch: r.branch,
  discardUnmergedWork: r.discard_unmerged_work === 1,
  createdAt: r.created_at,
  lastError: r.last_error ?? null,
  lastAttemptAt: r.last_attempt_at ?? null,
});

export const toWorktree = (r: Row): WorktreeInfo => ({
  taskId: r.task_id,
  seatId: r.seat_id ?? null,
  repoRoot: r.repo_root,
  path: r.path,
  branch: r.branch,
  baseSha: r.base_sha,
  headSha: r.head_sha ?? null,
  dirty: false,
  clonedDeps: pj(r.cloned_deps_json, []),
  state: r.state,
  createdAt: r.created_at,
});

function toSession(r: Row): EngineSession {
  const context: ContextUsage | null =
    r.ctx_used === null && r.ctx_window === null && r.ctx_used_prov === null
      ? null
      : {
          usedTokens: r.ctx_used ?? null,
          windowTokens: r.ctx_window ?? null,
          fraction: r.ctx_used !== null && r.ctx_window ? r.ctx_used / r.ctx_window : null,
          usedProvenance: (r.ctx_used_prov ?? 'unknown') as Provenance,
          windowProvenance: (r.ctx_window_prov ?? 'unknown') as Provenance,
          updatedAt: r.created_at,
        };
  return {
    id: r.id,
    taskId: r.task_id,
    seatId: r.seat_id,
    backend: r.backend,
    nativeId: r.native_id ?? null,
    model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null } satisfies ModelRef,
    cwd: r.cwd,
    state: r.state,
    successionReason: r.succession_reason ?? null,
    previousSessionId: r.previous_session_id ?? null,
    inputCache: r.cache_input_tokens > 0 ? { inputTokens: r.cache_input_tokens, cachedInputTokens: r.cached_input_tokens } : null,
    context,
    rate: pj<TokenRate | null>(r.rate_json, null),
    pid: r.pid ?? null,
    createdAt: r.created_at,
    closedAt: r.closed_at ?? null,
  };
}

export class RuntimeRepo {
  constructor(private readonly db: KernelDatabase) {}

  insertSession(s: EngineSession): void {
    this.db.run(
      'INSERT INTO engine_sessions(id, task_id, seat_id, backend, native_id, model_id, effort, cwd, state, succession_reason, previous_session_id, ctx_used, ctx_window, ctx_used_prov, ctx_window_prov, rate_json, cache_input_tokens, cached_input_tokens, pid, created_at, closed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id,
      s.taskId,
      s.seatId,
      s.backend,
      s.nativeId,
      s.model.modelId,
      s.model.effort,
      s.cwd,
      s.state,
      s.successionReason,
      s.previousSessionId,
      s.context?.usedTokens ?? null,
      s.context?.windowTokens ?? null,
      s.context?.usedProvenance ?? null,
      s.context?.windowProvenance ?? null,
      s.rate ? j(s.rate) : null,
      s.inputCache?.inputTokens ?? 0,
      s.inputCache?.cachedInputTokens ?? 0,
      s.pid,
      s.createdAt,
      s.closedAt,
    );
    this.db.changed({ kind: 'session', taskId: s.taskId, seatId: s.seatId });
  }
  getSession(id: EngineSessionId): EngineSession | null {
    const r = this.db.get('SELECT * FROM engine_sessions WHERE id = ?', id);
    return r ? toSession(r) : null;
  }
  sessionByNative(backend: BackendKind, nativeId: string): EngineSession | null {
    const r = this.db.get('SELECT * FROM engine_sessions WHERE backend = ? AND native_id = ?', backend, nativeId);
    return r ? toSession(r) : null;
  }
  sessionsOfTask(taskId: TaskId): EngineSession[] {
    return this.db.all('SELECT * FROM engine_sessions WHERE task_id = ? ORDER BY created_at', taskId).map(toSession);
  }
  sessionsOfSeat(taskId: TaskId, seatId: SeatId): EngineSession[] {
    return this.db
      .all('SELECT * FROM engine_sessions WHERE task_id = ? AND seat_id = ? ORDER BY created_at', taskId, seatId)
      .map(toSession);
  }
  openSessions(): EngineSession[] {
    return this.db.all("SELECT * FROM engine_sessions WHERE state IN ('starting','ready')").map(toSession);
  }

  updateSession(
    id: EngineSessionId,
    patch: Partial<Pick<EngineSession, 'nativeId' | 'state' | 'context' | 'pid' | 'closedAt' | 'model' | 'cwd' | 'rate' | 'inputCache'>>,
  ): void {
    this.db.patch(
      'engine_sessions',
      {
        native_id: patch.nativeId,
        state: patch.state,
        pid: patch.pid,
        closed_at: patch.closedAt,
        cwd: patch.cwd,
        ...(patch.model !== undefined ? { model_id: patch.model.modelId, effort: patch.model.effort } : {}),
        ...(patch.context !== undefined
          ? {
              ctx_used: patch.context?.usedTokens ?? null,
              ctx_window: patch.context?.windowTokens ?? null,
              ctx_used_prov: patch.context?.usedProvenance ?? null,
              ctx_window_prov: patch.context?.windowProvenance ?? null,
            }
          : {}),
        ...(patch.rate !== undefined ? { rate_json: patch.rate ? j(patch.rate) : null } : {}),
        ...(patch.inputCache !== undefined
          ? { cache_input_tokens: patch.inputCache?.inputTokens ?? 0, cached_input_tokens: patch.inputCache?.cachedInputTokens ?? 0 }
          : {}),
      },
      'id = ?',
      id,
    );
    if (patch.nativeId !== undefined || patch.state !== undefined || patch.model !== undefined) {
      const row = this.db.get('SELECT task_id,seat_id FROM engine_sessions WHERE id=?', id);
      if (row) this.db.changed({ kind: 'session', taskId: row.task_id, seatId: row.seat_id });
    }
  }

  transferNativeId(backend: BackendKind, nativeId: string, newSessionId: EngineSessionId): void {
    this.db.tx(() => {
      const previous = this.db.all(
        "UPDATE engine_sessions SET native_id = NULL WHERE backend = ? AND native_id = ? AND id <> ? AND state IN ('closed','crashed') RETURNING task_id,seat_id",
        backend,
        nativeId,
        newSessionId,
      );
      const current = this.db.get(
        'UPDATE engine_sessions SET native_id = ? WHERE id = ? RETURNING task_id,seat_id',
        nativeId,
        newSessionId,
      );
      if (current) previous.push(current);
      for (const row of previous) this.db.changed({ kind: 'session', taskId: row.task_id, seatId: row.seat_id });
    });
  }

  forgetSeatNativeSessions(taskId: TaskId, seatId: SeatId): void {
    this.db.run('UPDATE engine_sessions SET native_id = NULL WHERE task_id = ? AND seat_id = ?', taskId, seatId);
    this.db.changed({ kind: 'session', taskId, seatId });
  }

  addSessionStats(id: EngineSessionId, input: number | null, output: number | null, cache?: InputCacheUsage | null): void {
    const outputReported = typeof output === 'number' && Number.isFinite(output) ? 1 : 0;
    this.db.run(
      'UPDATE engine_sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, turns = turns + 1, output_reported_turns = output_reported_turns + ?, cache_input_tokens = cache_input_tokens + ?, cached_input_tokens = cached_input_tokens + ? WHERE id = ?',
      input ?? 0,
      outputReported ? output : 0,
      outputReported,
      cache?.inputTokens ?? 0,
      cache?.cachedInputTokens ?? 0,
      id,
    );
  }
  outputTokensOfSeat(taskId: TaskId, seatId: SeatId): number | null {
    const r = this.db.get(
      'SELECT SUM(output_tokens) AS o, SUM(output_reported_turns) AS t FROM engine_sessions WHERE task_id = ? AND seat_id = ?',
      taskId,
      seatId,
    );
    return r && Number(r.t ?? 0) > 0 ? Number(r.o ?? 0) : null;
  }

  insertWorktree(w: WorktreeInfo): void {
    this.db.run(
      'INSERT INTO worktrees(task_id, seat_id, repo_root, path, branch, base_sha, head_sha, cloned_deps_json, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      w.taskId,
      w.seatId,
      w.repoRoot,
      w.path,
      w.branch,
      w.baseSha,
      w.headSha,
      j(w.clonedDeps),
      w.state,
      w.createdAt,
    );
  }
  private findWorktree(taskId: TaskId, seatId: SeatId | null, activeOnly: boolean): WorktreeInfo | null {
    const seatCond = seatId ? 'seat_id = ?' : 'seat_id IS NULL';
    const sql = activeOnly
      ? `SELECT * FROM worktrees WHERE task_id = ? AND ${seatCond} AND state <> 'removed'`
      : `SELECT * FROM worktrees WHERE task_id = ? AND ${seatCond} ORDER BY created_at DESC, rowid DESC LIMIT 1`;
    const r = seatId ? this.db.get(sql, taskId, seatId) : this.db.get(sql, taskId);
    return r ? toWorktree(r) : null;
  }
  integrationHeads(taskIds: readonly TaskId[]) {
    return new Map<TaskId, string | null>(
      this.db
        .all(
          "SELECT task_id,head_sha FROM worktrees WHERE task_id IN (SELECT value FROM json_each(?)) AND seat_id IS NULL AND state <> 'removed'",
          j(taskIds),
        )
        .map((r) => [r.task_id, r.head_sha]),
    );
  }
  worktree(taskId: TaskId, seatId: SeatId | null): WorktreeInfo | null {
    return this.findWorktree(taskId, seatId, true);
  }

  worktreeAnyState(taskId: TaskId, seatId: SeatId | null): WorktreeInfo | null {
    return this.findWorktree(taskId, seatId, false);
  }
  worktrees(taskId: TaskId): WorktreeInfo[] {
    return this.db.all("SELECT * FROM worktrees WHERE task_id = ? AND state <> 'removed' ORDER BY created_at", taskId).map(toWorktree);
  }
  updateWorktree(pathKey: AbsPath, patch: Partial<Pick<WorktreeInfo, 'headSha' | 'state' | 'clonedDeps' | 'baseSha'>>): void {
    this.db.patch(
      'worktrees',
      {
        head_sha: patch.headSha,
        state: patch.state,
        base_sha: patch.baseSha,
        cloned_deps_json: patch.clonedDeps !== undefined ? j(patch.clonedDeps) : undefined,
      },
      'path = ?',
      pathKey,
    );
  }
  worktreeByPath(p: AbsPath): WorktreeInfo | null {
    const r = this.db.get('SELECT * FROM worktrees WHERE path = ?', p);
    return r ? toWorktree(r) : null;
  }

  upsertPendingWorktreeCleanup(c: Omit<PendingWorktreeCleanup, 'lastError' | 'lastAttemptAt'>): void {
    this.db.run(
      `INSERT INTO pending_worktree_cleanups(worktree_path, task_id, seat_id, repo_root, branch, discard_unmerged_work, created_at)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(worktree_path) DO UPDATE SET
         discard_unmerged_work = CASE WHEN excluded.discard_unmerged_work = 1 THEN 1 ELSE pending_worktree_cleanups.discard_unmerged_work END,
         branch = excluded.branch, repo_root = excluded.repo_root`,
      c.worktreePath,
      c.taskId,
      c.seatId,
      c.repoRoot,
      c.branch,
      c.discardUnmergedWork ? 1 : 0,
      c.createdAt,
    );
  }
  listPendingWorktreeCleanups(taskId?: TaskId): PendingWorktreeCleanup[] {
    const rows = taskId
      ? this.db.all('SELECT * FROM pending_worktree_cleanups WHERE task_id = ? ORDER BY created_at, rowid', taskId)
      : this.db.all('SELECT * FROM pending_worktree_cleanups ORDER BY created_at, rowid');
    return rows.map(toPendingWorktreeCleanup);
  }
  deletePendingWorktreeCleanup(worktreePath: AbsPath): void {
    this.db.run('DELETE FROM pending_worktree_cleanups WHERE worktree_path = ?', worktreePath);
  }
  recordPendingWorktreeCleanupError(worktreePath: AbsPath, error: string, attemptedAt: number): void {
    this.db.run(
      'UPDATE pending_worktree_cleanups SET last_error = ?, last_attempt_at = ? WHERE worktree_path = ?',
      error,
      attemptedAt,
      worktreePath,
    );
  }

  insertMergeIntent(
    intent: Omit<MergeIntent, 'stashSha' | 'stashMessage' | 'stashRestored' | 'mergedSha' | 'receiptSeq' | 'cleanupPending' | 'note'>,
  ): void {
    this.db.run(
      `INSERT INTO merge_intents(
        id, task_id, repo_root, target_branch, target_ref, expected_target_head, candidate_sha,
        integration_path, stash_sha, stash_message, stash_restored, merged_sha, receipt_seq, cleanup_pending, state, note, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,NULL,NULL,0,NULL,NULL,0,?,NULL,?,?)`,
      intent.id,
      intent.taskId,
      intent.repoRoot,
      intent.targetBranch,
      intent.targetRef,
      intent.expectedTargetHead,
      intent.candidateSha,
      intent.integrationPath,
      intent.state,
      intent.createdAt,
      intent.updatedAt,
    );
  }
  recordMergeIntentStash(id: string, stashSha: string, stashMessage: string, updatedAt: number): void {
    this.db.run(
      'UPDATE merge_intents SET stash_sha = ?, stash_message = ?, stash_restored = 0, updated_at = ? WHERE id = ?',
      stashSha,
      stashMessage,
      updatedAt,
      id,
    );
  }
  markMergeIntentStashRestored(id: string, updatedAt: number): void {
    this.db.run('UPDATE merge_intents SET stash_restored = 1, updated_at = ? WHERE id = ?', updatedAt, id);
  }
  getMergeIntent(id: string): MergeIntent | null {
    const r = this.db.get('SELECT * FROM merge_intents WHERE id = ?', id);
    return r ? toMergeIntent(r) : null;
  }
  listMergeIntentsByState(state: MergeIntentState): MergeIntent[] {
    return this.db.all('SELECT * FROM merge_intents WHERE state = ? ORDER BY created_at, rowid', state).map(toMergeIntent);
  }
  listMergeIntentsNeedingCleanup(): MergeIntent[] {
    return this.db
      .all("SELECT * FROM merge_intents WHERE state = 'completed' AND cleanup_pending = 1 ORDER BY updated_at, rowid")
      .map(toMergeIntent);
  }
  listMergeIntentsOfTask(taskId: TaskId): MergeIntent[] {
    return this.db.all('SELECT * FROM merge_intents WHERE task_id = ? ORDER BY created_at, rowid', taskId).map(toMergeIntent);
  }
  completeMergeIntent(
    id: string,
    data: { mergedSha: string; receiptSeq: BoardSeq; cleanupPending: boolean; updatedAt: number; note?: string | null },
  ): void {
    this.db.run(
      "UPDATE merge_intents SET state = 'completed', merged_sha = ?, receipt_seq = ?, cleanup_pending = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?",
      data.mergedSha,
      data.receiptSeq,
      data.cleanupPending ? 1 : 0,
      data.note ?? null,
      data.updatedAt,
      id,
    );
  }
  updateMergeIntentState(id: string, state: MergeIntentState, updatedAt: number, note?: string | null): void {
    this.db.run(
      'UPDATE merge_intents SET state = ?, note = COALESCE(?, note), updated_at = ? WHERE id = ?',
      state,
      note ?? null,
      updatedAt,
      id,
    );
  }
  clearMergeIntentCleanup(id: string, updatedAt: number): void {
    this.db.run('UPDATE merge_intents SET cleanup_pending = 0, updated_at = ? WHERE id = ?', updatedAt, id);
  }

  insertQuota(s: QuotaSnapshot): void {
    this.db.run(
      'INSERT OR REPLACE INTO quota_snapshots(backend, grp, plan, windows_json, provenance, fetched_at) VALUES (?,?,?,?,?,?)',
      s.backend,
      s.group ?? '',
      s.plan,
      j(s.windows),
      s.provenance,
      s.fetchedAt,
    );
  }
  replaceBackendQuotas(backend: BackendKind, snapshots: QuotaSnapshot[]): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM quota_snapshots WHERE backend = ?', backend);
      for (const s of snapshots) this.insertQuota(s);
    });
  }
  latestQuotas(): QuotaSnapshot[] {
    return this.db
      .all(
        'SELECT q.* FROM quota_snapshots q JOIN (SELECT backend, grp, MAX(fetched_at) AS m FROM quota_snapshots GROUP BY backend, grp) l ON l.backend = q.backend AND l.grp = q.grp AND l.m = q.fetched_at ORDER BY q.backend, q.grp',
      )
      .map((r) => ({
        backend: r.backend,
        group: r.grp === '' ? null : r.grp,
        plan: r.plan ?? null,
        windows: pj(r.windows_json, []),
        provenance: r.provenance as Provenance,
        fetchedAt: r.fetched_at,
      }));
  }
  modelContextWindow(backend: BackendKind, modelId: string): number | null {
    return (
      this.db.get('SELECT window_tokens FROM model_context_windows WHERE backend = ? AND model_id = ?', backend, modelId)?.window_tokens ??
      null
    );
  }
  recordModelContextWindow(backend: BackendKind, modelId: string, window: number, source: 'usage' | 'metadata', at: number): void {
    if (!Number.isSafeInteger(window) || window <= 0) return;
    this.db.run(
      "INSERT INTO model_context_windows (backend, model_id, window_tokens, source, observed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (backend, model_id) DO UPDATE SET window_tokens = excluded.window_tokens, source = excluded.source, observed_at = excluded.observed_at WHERE excluded.source = 'usage' AND model_context_windows.source = 'metadata' OR excluded.source = model_context_windows.source AND excluded.observed_at >= model_context_windows.observed_at",
      backend,
      modelId,
      window,
      source,
      at,
    );
  }
}
