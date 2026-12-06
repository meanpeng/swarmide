import type { AbsPath, BackendKind, ContextUsage, Effort, EngineSession, EngineSessionId, InputCacheUsage, ModelRef, Provenance, QuotaSnapshot, SeatId, TaskId, TokenRate, WorktreeInfo } from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

export const toWorktree = (r: Row): WorktreeInfo => ({
  taskId: r.task_id, seatId: r.seat_id ?? null, repoRoot: r.repo_root, path: r.path, branch: r.branch,
  baseSha: r.base_sha, headSha: r.head_sha ?? null, dirty: false, clonedDeps: pj(r.cloned_deps_json, []), state: r.state, createdAt: r.created_at,
});

function toSession(r: Row): EngineSession {
  const context: ContextUsage | null = r.ctx_used === null && r.ctx_window === null && r.ctx_used_prov === null ? null : {
    usedTokens: r.ctx_used ?? null, windowTokens: r.ctx_window ?? null,
    fraction: r.ctx_used !== null && r.ctx_window ? r.ctx_used / r.ctx_window : null,
    usedProvenance: (r.ctx_used_prov ?? 'unknown') as Provenance, windowProvenance: (r.ctx_window_prov ?? 'unknown') as Provenance, updatedAt: r.created_at,
  };
  return {
    id: r.id, taskId: r.task_id, seatId: r.seat_id, backend: r.backend, nativeId: r.native_id ?? null,
    model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null } satisfies ModelRef,
    cwd: r.cwd, state: r.state, successionReason: r.succession_reason ?? null, previousSessionId: r.previous_session_id ?? null,
    inputCache: r.cache_input_tokens > 0 ? { inputTokens: r.cache_input_tokens, cachedInputTokens: r.cached_input_tokens } : null,
    context, rate: pj<TokenRate | null>(r.rate_json, null), pid: r.pid ?? null, createdAt: r.created_at, closedAt: r.closed_at ?? null,
  };
}

export class RuntimeRepo {
  constructor(private readonly db: KernelDatabase) {}

  insertSession(s: EngineSession): void {
    this.db.run(
      'INSERT INTO engine_sessions(id, task_id, seat_id, backend, native_id, model_id, effort, cwd, state, succession_reason, previous_session_id, ctx_used, ctx_window, ctx_used_prov, ctx_window_prov, rate_json, cache_input_tokens, cached_input_tokens, pid, created_at, closed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.taskId, s.seatId, s.backend, s.nativeId, s.model.modelId, s.model.effort, s.cwd, s.state, s.successionReason, s.previousSessionId,
      s.context?.usedTokens ?? null, s.context?.windowTokens ?? null, s.context?.usedProvenance ?? null, s.context?.windowProvenance ?? null,
      s.rate ? j(s.rate) : null, s.inputCache?.inputTokens ?? 0, s.inputCache?.cachedInputTokens ?? 0, s.pid, s.createdAt, s.closedAt,
    );
  }
  getSession(id: EngineSessionId): EngineSession | null { const r = this.db.get('SELECT * FROM engine_sessions WHERE id = ?', id); return r ? toSession(r) : null; }
  sessionByNative(backend: BackendKind, nativeId: string): EngineSession | null { const r = this.db.get('SELECT * FROM engine_sessions WHERE backend = ? AND native_id = ?', backend, nativeId); return r ? toSession(r) : null; }
  sessionsOfTask(taskId: TaskId): EngineSession[] { return this.db.all('SELECT * FROM engine_sessions WHERE task_id = ? ORDER BY created_at', taskId).map(toSession); }
  sessionsOfSeat(taskId: TaskId, seatId: SeatId): EngineSession[] { return this.db.all('SELECT * FROM engine_sessions WHERE task_id = ? AND seat_id = ? ORDER BY created_at', taskId, seatId).map(toSession); }
  openSessions(): EngineSession[] { return this.db.all("SELECT * FROM engine_sessions WHERE state IN ('starting','ready')").map(toSession); }

  updateSession(id: EngineSessionId, patch: Partial<Pick<EngineSession, 'nativeId' | 'state' | 'context' | 'pid' | 'closedAt' | 'model' | 'cwd' | 'rate' | 'inputCache'>>): void {
    const sets: string[] = [], vals: unknown[] = [];
    if (patch.nativeId !== undefined) { sets.push('native_id = ?'); vals.push(patch.nativeId); }
    if (patch.state !== undefined) { sets.push('state = ?'); vals.push(patch.state); }
    if (patch.pid !== undefined) { sets.push('pid = ?'); vals.push(patch.pid); }
    if (patch.closedAt !== undefined) { sets.push('closed_at = ?'); vals.push(patch.closedAt); }
    if (patch.cwd !== undefined) { sets.push('cwd = ?'); vals.push(patch.cwd); }
    if (patch.model !== undefined) { sets.push('model_id = ?', 'effort = ?'); vals.push(patch.model.modelId, patch.model.effort); }
    if (patch.context !== undefined) { sets.push('ctx_used = ?', 'ctx_window = ?', 'ctx_used_prov = ?', 'ctx_window_prov = ?'); vals.push(patch.context?.usedTokens ?? null, patch.context?.windowTokens ?? null, patch.context?.usedProvenance ?? null, patch.context?.windowProvenance ?? null); }
    if (patch.rate !== undefined) { sets.push('rate_json = ?'); vals.push(patch.rate ? j(patch.rate) : null); }
    if (patch.inputCache !== undefined) {
      sets.push('cache_input_tokens = ?', 'cached_input_tokens = ?');
      vals.push(patch.inputCache?.inputTokens ?? 0, patch.inputCache?.cachedInputTokens ?? 0);
    }
    if (sets.length) this.db.run(`UPDATE engine_sessions SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
  }

  transferNativeId(backend: BackendKind, nativeId: string, newSessionId: EngineSessionId): void {
    this.db.tx(() => {
      this.db.run("UPDATE engine_sessions SET native_id = NULL WHERE backend = ? AND native_id = ? AND id <> ? AND state IN ('closed','crashed')", backend, nativeId, newSessionId);
      this.db.run('UPDATE engine_sessions SET native_id = ? WHERE id = ?', nativeId, newSessionId);
    });
  }

  forgetSeatNativeSessions(taskId: TaskId, seatId: SeatId): void {
    this.db.run('UPDATE engine_sessions SET native_id = NULL WHERE task_id = ? AND seat_id = ?', taskId, seatId);
  }

  addSessionStats(id: EngineSessionId, input: number | null, output: number | null, cache?: InputCacheUsage | null): void {
    const outputReported = typeof output === 'number' && Number.isFinite(output) ? 1 : 0;
    this.db.run(
      'UPDATE engine_sessions SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, turns = turns + 1, output_reported_turns = output_reported_turns + ?, cache_input_tokens = cache_input_tokens + ?, cached_input_tokens = cached_input_tokens + ? WHERE id = ?',
      input ?? 0, outputReported ? output : 0, outputReported, cache?.inputTokens ?? 0, cache?.cachedInputTokens ?? 0, id,
    );
  }
  outputTokensOfSeat(taskId: TaskId, seatId: SeatId): number | null {
    const r = this.db.get('SELECT SUM(output_tokens) AS o, SUM(output_reported_turns) AS t FROM engine_sessions WHERE task_id = ? AND seat_id = ?', taskId, seatId);
    return r && Number(r.t ?? 0) > 0 ? Number(r.o ?? 0) : null;
  }

  insertWorktree(w: WorktreeInfo): void {
    this.db.run('INSERT INTO worktrees(task_id, seat_id, repo_root, path, branch, base_sha, head_sha, cloned_deps_json, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      w.taskId, w.seatId, w.repoRoot, w.path, w.branch, w.baseSha, w.headSha, j(w.clonedDeps), w.state, w.createdAt);
  }
  worktree(taskId: TaskId, seatId: SeatId | null): WorktreeInfo | null {
    const r = seatId
      ? this.db.get("SELECT * FROM worktrees WHERE task_id = ? AND seat_id = ? AND state <> 'removed'", taskId, seatId)
      : this.db.get("SELECT * FROM worktrees WHERE task_id = ? AND seat_id IS NULL AND state <> 'removed'", taskId);
    return r ? toWorktree(r) : null;
  }
  worktreeAnyState(taskId: TaskId, seatId: SeatId | null): WorktreeInfo | null {
    const r = seatId
      ? this.db.get('SELECT * FROM worktrees WHERE task_id = ? AND seat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', taskId, seatId)
      : this.db.get('SELECT * FROM worktrees WHERE task_id = ? AND seat_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1', taskId);
    return r ? toWorktree(r) : null;
  }
  worktrees(taskId: TaskId): WorktreeInfo[] { return this.db.all("SELECT * FROM worktrees WHERE task_id = ? AND state <> 'removed' ORDER BY created_at", taskId).map(toWorktree); }
  updateWorktree(pathKey: AbsPath, patch: Partial<Pick<WorktreeInfo, 'headSha' | 'state' | 'clonedDeps' | 'baseSha'>>): void {
    const sets: string[] = [], vals: unknown[] = [];
    if (patch.headSha !== undefined) { sets.push('head_sha = ?'); vals.push(patch.headSha); }
    if (patch.state !== undefined) { sets.push('state = ?'); vals.push(patch.state); }
    if (patch.clonedDeps !== undefined) { sets.push('cloned_deps_json = ?'); vals.push(j(patch.clonedDeps)); }
    if (patch.baseSha !== undefined) { sets.push('base_sha = ?'); vals.push(patch.baseSha); }
    if (sets.length) this.db.run(`UPDATE worktrees SET ${sets.join(', ')} WHERE path = ?`, ...vals, pathKey);
  }
  worktreeByPath(p: AbsPath): WorktreeInfo | null { const r = this.db.get('SELECT * FROM worktrees WHERE path = ?', p); return r ? toWorktree(r) : null; }

  insertQuota(s: QuotaSnapshot): void {
    this.db.run('INSERT OR REPLACE INTO quota_snapshots(backend, grp, plan, windows_json, provenance, fetched_at) VALUES (?,?,?,?,?,?)',
      s.backend, s.group ?? '', s.plan, j(s.windows), s.provenance, s.fetchedAt);
  }
  replaceBackendQuotas(backend: BackendKind, snapshots: QuotaSnapshot[]): void {
    this.db.tx(() => {
      this.db.run('DELETE FROM quota_snapshots WHERE backend = ?', backend);
      for (const s of snapshots) this.insertQuota(s);
    });
  }
  latestQuotas(): QuotaSnapshot[] {
    return this.db.all('SELECT q.* FROM quota_snapshots q JOIN (SELECT backend, grp, MAX(fetched_at) AS m FROM quota_snapshots GROUP BY backend, grp) l ON l.backend = q.backend AND l.grp = q.grp AND l.m = q.fetched_at ORDER BY q.backend, q.grp')
      .map((r) => ({ backend: r.backend, group: r.grp === '' ? null : r.grp, plan: r.plan ?? null, windows: pj(r.windows_json, []), provenance: r.provenance as Provenance, fetchedAt: r.fetched_at }));
  }
  modelContextWindow(backend: BackendKind, modelId: string): number | null {
    return this.db.get('SELECT window_tokens FROM model_context_windows WHERE backend = ? AND model_id = ?', backend, modelId)?.window_tokens ?? null;
  }
  recordModelContextWindow(backend: BackendKind, modelId: string, window: number, source: 'usage' | 'metadata', at: number): void {
    if (!Number.isSafeInteger(window) || window <= 0) return;
    this.db.run(
      "INSERT INTO model_context_windows (backend, model_id, window_tokens, source, observed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (backend, model_id) DO UPDATE SET window_tokens = excluded.window_tokens, source = excluded.source, observed_at = excluded.observed_at WHERE excluded.source = 'usage' AND model_context_windows.source = 'metadata' OR excluded.source = model_context_windows.source AND excluded.observed_at >= model_context_windows.observed_at",
      backend, modelId, window, source, at,
    );
  }
}
