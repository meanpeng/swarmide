import type {
  AttributionQuality, BackendKind, BoardSeq, CandidateId, Effort, EpochMs, FieldRecord, FieldRecordConfounder, FieldRecordId, FieldRecordStatus,
  ModelSegment, ProfileClaimKind, ProfileClaimStoredStatus, RoleCategory, SeatId, TalentCandidate, TaskId,
} from '@swarmide/shared';
import { j, pj, placeholders, type KernelDatabase, type Row } from './database';

const toCandidate = (r: Row): TalentCandidate => ({
  id: r.id, name: r.name, model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null },
  strengths: r.strengths, weaknesses: r.weaknesses, available: r.available === 1, rosterAnchor: r.roster_anchor ?? null,
});

const EMPTY_METRICS = { reviewRounds: null, blockersRaised: null, blockersUpheld: null, wallMinutes: null, outputTokens: null };

const toFieldRecord = (r: Row): FieldRecord => {
  const status = (r.status ?? (r.confirmed_by_user === 1 ? 'confirmed' : 'draft')) as FieldRecordStatus;
  return {
    id: r.id, candidateId: r.candidate_id, taskId: r.task_id ?? null, seatHandle: r.seat_handle, summary: r.summary,
    metrics: { ...EMPTY_METRICS, ...pj(r.metrics_json, {}) },
    confirmedByUser: status === 'confirmed', createdAt: r.created_at,
    status, profileKey: r.profile_key ?? null, backend: r.backend ?? null, modelId: r.model_id ?? null, effort: (r.effort ?? null) as Effort | null,
    roleCategory: (r.role_category ?? null) as RoleCategory | null, seatId: r.seat_id ?? null, segmentId: r.segment_id ?? null,
    evaluator: r.evaluator ?? null, attributionQuality: (r.attribution_quality ?? 'legacy') as AttributionQuality,
    confounders: pj<FieldRecordConfounder[]>(r.confounders_json, []), taskLabel: r.task_label ?? null,
    taskGroupKey: r.task_group_key ?? null,
    batchSeq: (r.batch_seq ?? null) as BoardSeq | null, decidedAt: r.decided_at ?? null, revokedAt: r.revoked_at ?? null,
  };
};

const toSegment = (r: Row): ModelSegment => ({
  id: r.id, taskId: r.task_id, seatId: r.seat_id, backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null,
  profileKey: r.profile_key, reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at ?? null,
});

export interface StoredClaim {
  id: string;
  profileKey: string;
  kind: ProfileClaimKind;
  text: string;
  status: ProfileClaimStoredStatus;
  evidenceRecordIds: FieldRecordId[];
  lastEvidenceAt: number | null;
  createdAt: number;
  updatedAt: number;
}

const toClaim = (r: Row): StoredClaim => ({
  id: r.id, profileKey: r.profile_key, kind: r.kind, text: r.text, status: r.status,
  evidenceRecordIds: pj<FieldRecordId[]>(r.evidence_json, []), lastEvidenceAt: r.last_evidence_at ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const toRevision = (r: Row): StoredRevision => ({
  profileKey: r.profile_key, rev: Number(r.rev), actor: r.actor, note: r.note,
  taskId: r.task_id ?? null, proposalSeq: r.proposal_seq ?? null, snapshot: pj<StoredClaim[]>(r.snapshot_json, []), createdAt: r.created_at,
});

export interface StoredRevision {
  profileKey: string; rev: number; actor: 'user' | 'lead' | 'kernel'; note: string; taskId: TaskId | null;
  proposalSeq: BoardSeq | null; snapshot: StoredClaim[]; createdAt: number;
}

export interface VerdictStatRow {
  assignmentId: string; round: number; reviewedSha: string; createdAt: number; segmentId: string | null;
  raw: number; autoDemoted: number; current: number; waived: boolean;
}

/** Fields of a field record stored in v3 SQLite. */
export type FieldRecordInsert = FieldRecord & {
  projectHash?: string | null;
  dedupeKey?: string | null;
};

export class TalentRepo {
  constructor(private readonly db: KernelDatabase) {}

  clearRosterMirrorFlags(conflictKey: string, dirtyKey: string): void {
    this.db.run('DELETE FROM meta WHERE key IN (?, ?)', conflictKey, dirtyKey);
  }

  upsertCandidate(c: TalentCandidate): void {
    this.db.run(
      `INSERT INTO talent_candidates(id,name,backend,model_id,effort,strengths,weaknesses,available,roster_anchor) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, backend=excluded.backend, model_id=excluded.model_id, effort=excluded.effort,
         strengths=excluded.strengths, weaknesses=excluded.weaknesses, available=excluded.available, roster_anchor=excluded.roster_anchor`,
      c.id, c.name, c.model.backend, c.model.modelId, c.model.effort, c.strengths, c.weaknesses, c.available ? 1 : 0, c.rosterAnchor,
    );
  }
  candidates = (): TalentCandidate[] => this.db.all('SELECT * FROM talent_candidates ORDER BY backend, name').map(toCandidate);
  candidate = (id: CandidateId): TalentCandidate | null => { const r = this.db.get('SELECT * FROM talent_candidates WHERE id = ?', id); return r ? toCandidate(r) : null; };
  setCandidateAvailable = (id: CandidateId, available: boolean): void => { this.db.run('UPDATE talent_candidates SET available = ? WHERE id = ?', available ? 1 : 0, id); };

  // ---- L1 field records ----
  insertFieldRecord(f: FieldRecordInsert): void {
    const status = f.status ?? (f.confirmedByUser ? 'confirmed' : 'draft');
    const taskGroupKey = f.taskGroupKey !== undefined ? f.taskGroupKey : (f.taskId ?? null);
    this.db.run(
      `INSERT INTO field_records(id,candidate_id,task_id,seat_handle,summary,metrics_json,confirmed_by_user,created_at,
         status,profile_key,backend,model_id,effort,role_category,seat_id,segment_id,evaluator,attribution_quality,confounders_json,
         task_label,task_group_key,project_hash,dedupe_key,batch_seq,decided_at,revoked_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      f.id, f.candidateId, f.taskId, f.seatHandle, f.summary, j(f.metrics), status === 'confirmed' ? 1 : 0, f.createdAt,
      status, f.profileKey ?? null, f.backend ?? null, f.modelId ?? null, f.effort ?? null, f.roleCategory ?? null, f.seatId ?? null,
      f.segmentId ?? null, f.evaluator ?? null, f.attributionQuality ?? 'clean', j(f.confounders ?? []), f.taskLabel ?? null,
      taskGroupKey, f.projectHash ?? null, f.dedupeKey ?? null, f.batchSeq ?? null, f.decidedAt ?? null, f.revokedAt ?? null,
    );
  }
  fieldRecord = (id: FieldRecordId): FieldRecord | null => { const r = this.db.get('SELECT * FROM field_records WHERE id = ?', id); return r ? toFieldRecord(r) : null; };
  fieldRecordByDedupeKey = (key: string): FieldRecord | null => { const r = this.db.get('SELECT * FROM field_records WHERE dedupe_key = ?', key); return r ? toFieldRecord(r) : null; };
  /** Unfiltered (all statuses); global consumers must use `fieldRecordsFiltered`. */
  fieldRecords = (taskId?: TaskId): FieldRecord[] => this.fieldRecordsFiltered({ status: 'all', taskId });
  fieldRecordsFiltered(f: { status?: FieldRecordStatus | 'all'; taskId?: TaskId; profileKey?: string }): FieldRecord[] {
    const where: string[] = [], vals: unknown[] = [];
    const status = f.status ?? 'confirmed';
    if (status !== 'all') { where.push('status = ?'); vals.push(status); }
    if (f.taskId) { where.push('task_id = ?'); vals.push(f.taskId); }
    if (f.profileKey) { where.push('profile_key = ?'); vals.push(f.profileKey); }
    return this.db.all(`SELECT * FROM field_records ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`, ...vals).map(toFieldRecord);
  }
  fieldRecordProjectHashes(ids: FieldRecordId[]): Map<FieldRecordId, string | null> {
    const out = new Map<FieldRecordId, string | null>(ids.map((id) => [id, null]));
    const unique = [...out.keys()];
    for (let i = 0; i < unique.length; i += 500) {
      const batch = unique.slice(i, i + 500);
      for (const r of this.db.all(`SELECT id, project_hash FROM field_records WHERE id IN (${placeholders(batch.length)})`, ...batch)) {
        out.set(r.id as FieldRecordId, (r.project_hash ?? null) as string | null);
      }
    }
    return out;
  }
  updateFieldRecord(id: FieldRecordId, patch: {
    summary?: string; confirmedByUser?: boolean; status?: FieldRecordStatus; decidedAt?: number | null;
    revokedAt?: number | null; revokeReason?: string | null; batchSeq?: number | null;
    metrics?: FieldRecord['metrics']; confounders?: FieldRecordConfounder[]; roleCategory?: RoleCategory | null;
    attributionQuality?: AttributionQuality; taskLabel?: string | null;
  }): void {
    const cols: Record<string, unknown> = {};
    if (patch.summary !== undefined) cols.summary = patch.summary;
    const status = patch.status ?? (patch.confirmedByUser === undefined ? undefined : patch.confirmedByUser ? 'confirmed' : 'draft');
    if (status !== undefined) { cols.status = status; cols.confirmed_by_user = status === 'confirmed' ? 1 : 0; }
    cols.decided_at = patch.decidedAt;
    cols.revoked_at = patch.revokedAt;
    cols.revoke_reason = patch.revokeReason;
    cols.batch_seq = patch.batchSeq;
    cols.metrics_json = patch.metrics !== undefined ? j(patch.metrics) : undefined;
    cols.confounders_json = patch.confounders !== undefined ? j(patch.confounders) : undefined;
    cols.role_category = patch.roleCategory;
    cols.attribution_quality = patch.attributionQuality;
    cols.task_label = patch.taskLabel;
    this.db.patch('field_records', cols, 'id = ?', id);
  }

  // ---- model segments ----
  insertSegment(s: ModelSegment): void {
    this.db.run('INSERT INTO seat_model_segments(id, task_id, seat_id, backend, model_id, effort, profile_key, reason, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      s.id, s.taskId, s.seatId, s.backend, s.modelId, s.effort, s.profileKey, s.reason, s.startedAt, s.endedAt);
  }
  segmentsOfSeat = (taskId: TaskId, seatId: SeatId): ModelSegment[] =>
    this.db.all('SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? ORDER BY started_at, rowid', taskId, seatId).map(toSegment);
  executionSegments(filter: { profileKeys: readonly string[] } | { taskId: TaskId }) {
    if ('profileKeys' in filter && !filter.profileKeys.length) return [];
    const where = 'taskId' in filter ? 's.task_id = ?' : `s.profile_key IN (${placeholders(filter.profileKeys.length)})`;
    const args = 'taskId' in filter ? [filter.taskId] : filter.profileKeys;
    return this.db.all(`SELECT s.*,
      (SELECT COUNT(*) FROM seat_turn_spans t WHERE t.task_id = s.task_id AND t.seat_id = s.seat_id
       AND t.segment_id = s.id AND t.ended_at IS NOT NULL) AS finished_turns,
      EXISTS (SELECT 1 FROM field_records f WHERE f.profile_key = s.profile_key AND f.segment_id = s.id
        AND f.status = 'confirmed' AND json_array_length(f.confounders_json) > 0) AS confounded
      FROM seat_model_segments s WHERE ${where} ORDER BY s.started_at, s.rowid`, ...args).map((r) => ({
        segment: toSegment(r), outputTokens: Number(r.output_tokens), reportedTurns: Number(r.output_turns), finishedTurns: Number(r.finished_turns), confounded: r.confounded === 1,
      }));
  }
  segment = (id: string): ModelSegment | null => { const r = this.db.get('SELECT * FROM seat_model_segments WHERE id = ?', id); return r ? toSegment(r) : null; };
  openSegment = (taskId: TaskId, seatId: SeatId): ModelSegment | null => {
    const r = this.db.get('SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1', taskId, seatId);
    return r ? toSegment(r) : null;
  };
  closeSegment(id: string, endedAt: number): void { this.db.run('UPDATE seat_model_segments SET ended_at = ? WHERE id = ? AND ended_at IS NULL', endedAt, id); }
  retargetSegment(id: string, model: { backend: BackendKind; modelId: string; effort: Effort | null }, profileKey: string): void {
    this.db.run('UPDATE seat_model_segments SET backend = ?, model_id = ?, effort = ?, profile_key = ? WHERE id = ?', model.backend, model.modelId, model.effort, profileKey, id);
  }
  /** Only counts turns that actually reported a numeric outputTokens (distinguishes reported 0 from unreported null). */
  addSegmentOutputTokens(taskId: TaskId, seatId: SeatId, segmentId: string | null, outputTokens: number | null): void {
    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) return;
    const targetId = segmentId ?? this.openSegment(taskId, seatId)?.id ?? null;
    if (!targetId) return;
    this.db.run('UPDATE seat_model_segments SET output_tokens = output_tokens + ?, output_turns = output_turns + 1 WHERE id = ?', outputTokens, targetId);
  }
  segmentOutputTokens(segmentId: string): number | null {
    const r = this.db.get('SELECT output_tokens, output_turns FROM seat_model_segments WHERE id = ?', segmentId);
    return r && Number(r.output_turns ?? 0) > 0 ? Number(r.output_tokens ?? 0) : null;
  }

  // ---- turn spans ----
  openTurnSpan(id: string, taskId: TaskId, seatId: SeatId, segmentId: string | null, startedAt: number): void {
    this.db.run('INSERT INTO seat_turn_spans(id, task_id, seat_id, segment_id, started_at) VALUES (?,?,?,?,?)', id, taskId, seatId, segmentId, startedAt);
  }
  closeTurnSpan(id: string, endedAt: number): void { this.db.run('UPDATE seat_turn_spans SET ended_at = ? WHERE id = ? AND ended_at IS NULL', endedAt, id); }
  latestTurnEndedAtBySeat(taskId: TaskId): Map<SeatId, EpochMs> {
    const rows = this.db.all('SELECT seat_id, MAX(ended_at) AS max_ended_at FROM seat_turn_spans WHERE task_id = ? AND ended_at IS NOT NULL GROUP BY seat_id', taskId);
    const out = new Map<SeatId, EpochMs>();
    for (const r of rows) if (typeof r.seat_id === 'string' && r.max_ended_at != null) out.set(r.seat_id as SeatId, Number(r.max_ended_at));
    return out;
  }
  /**
   * Closed spans belonging to `segmentId` (or overlapping [from, to) when segment_id is NULL);
   * when `liveSpan` is supplied (the exact span ID currently running in this process's TurnStream),
   * includes ONLY that live span's elapsed time — never orphan open spans left by a prior crashed process.
   */
  activeWorkMs(
    taskId: TaskId,
    seatId: SeatId,
    from: number,
    to: number,
    segmentId?: string | null,
    liveSpan?: { spanId: string; endMs: number } | null,
  ): number | null {
    const rows = segmentId
      ? this.db.all(
          'SELECT started_at, ended_at, segment_id FROM seat_turn_spans WHERE task_id = ? AND seat_id = ? AND ended_at IS NOT NULL AND (segment_id = ? OR (segment_id IS NULL AND ended_at > ? AND started_at < ?))',
          taskId, seatId, segmentId, from, to,
        )
      : this.db.all(
          'SELECT started_at, ended_at, segment_id FROM seat_turn_spans WHERE task_id = ? AND seat_id = ? AND ended_at IS NOT NULL AND ended_at > ? AND started_at < ?',
          taskId, seatId, from, to,
        );
    let total = 0;
    let found = rows.length > 0;
    for (const r of rows) {
      if (segmentId && r.segment_id === segmentId) total += Math.max(0, Number(r.ended_at) - Number(r.started_at));
      else total += Math.max(0, Math.min(Number(r.ended_at), to) - Math.max(Number(r.started_at), from));
    }
    if (liveSpan) {
      const open = this.db.get(
        'SELECT started_at, segment_id FROM seat_turn_spans WHERE id = ? AND task_id = ? AND seat_id = ? AND ended_at IS NULL',
        liveSpan.spanId, taskId, seatId,
      );
      if (open && (!segmentId || open.segment_id === segmentId || (open.segment_id == null && Number(open.started_at) >= from && Number(open.started_at) < to))) {
        found = true;
        total += Math.max(0, liveSpan.endMs - Number(open.started_at));
      }
    }
    return found ? total : null;
  }

  // ---- metric sources ----
  seatEventsOfKind(taskId: TaskId, seatId: SeatId, kind: string): { seq: number; payload: Record<string, unknown> | null; createdAt: number; segmentId: string | null }[] {
    return this.db.all("SELECT seq, payload_json, created_at, json_extract(from_snapshot_json, '$.segmentId') AS segment_id FROM board_events WHERE task_id = ? AND from_seat_id = ? AND kind = ? ORDER BY seq", taskId, seatId, kind)
      .map((r) => ({ seq: Number(r.seq), payload: pj<Record<string, unknown> | null>(r.payload_json, null), createdAt: Number(r.created_at), segmentId: (r.segment_id ?? null) as string | null }));
  }
  kernelEventsOfType(taskId: TaskId, type: string): { seq: number; payload: Record<string, unknown>; createdAt: number }[] {
    return this.db.all("SELECT seq, payload_json, created_at FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.type') = ? ORDER BY seq", taskId, type)
      .map((r) => ({ seq: Number(r.seq), payload: pj<Record<string, unknown>>(r.payload_json, {}), createdAt: Number(r.created_at) }));
  }
  verdictStats(taskId: TaskId, checkerSeatId: SeatId): VerdictStatRow[] {
    return this.db.all(`SELECT v.assignment_id, v.round, v.reviewed_sha, v.created_at, v.segment_id, v.raw_blockers_count, v.auto_demoted_count,
        json_array_length(v.blockers_json) AS current,
        EXISTS (SELECT 1 FROM gates e WHERE e.task_id = v.task_id AND e.kind = 'review_escalation' AND json_extract(e.state_json, '$.decision') = 'waive'
          AND json_extract(e.state_json, '$.assignmentId') = v.assignment_id AND json_extract(e.state_json, '$.round') = v.round
          AND json_extract(e.state_json, '$.reviewedSha') = v.reviewed_sha) AS waived
      FROM review_verdicts v WHERE v.task_id = ? AND v.checker_seat_id = ? ORDER BY v.created_at`, taskId, checkerSeatId)
      .map((r) => ({
        assignmentId: r.assignment_id, round: Number(r.round), reviewedSha: r.reviewed_sha, createdAt: Number(r.created_at),
        segmentId: (r.segment_id ?? null) as string | null,
        raw: Number(r.raw_blockers_count ?? r.current ?? 0), autoDemoted: Number(r.auto_demoted_count ?? 0), current: Number(r.current ?? 0), waived: Number(r.waived) === 1,
      }));
  }
  outputTokensInWindow(taskId: TaskId, seatId: SeatId, from: number, to: number): number | null {
    const r = this.db.get('SELECT SUM(output_tokens) AS o, SUM(output_reported_turns) AS t FROM engine_sessions WHERE task_id = ? AND seat_id = ? AND created_at >= ? AND created_at < ?', taskId, seatId, from, to);
    return r && Number(r.t ?? 0) > 0 ? Number(r.o ?? 0) : null;
  }

  // ---- L3 claims & revisions ----
  claimsOf = (profileKey: string): StoredClaim[] => this.db.all('SELECT * FROM model_profile_claims WHERE profile_key = ? ORDER BY created_at, rowid', profileKey).map(toClaim);
  allClaims = (): StoredClaim[] => this.db.all('SELECT * FROM model_profile_claims ORDER BY profile_key, created_at, rowid').map(toClaim);
  claim = (id: string): StoredClaim | null => { const r = this.db.get('SELECT * FROM model_profile_claims WHERE id = ?', id); return r ? toClaim(r) : null; };
  upsertClaim(c: StoredClaim): void {
    this.db.run(`INSERT INTO model_profile_claims(id, profile_key, kind, text, status, evidence_json, last_evidence_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, text = excluded.text, status = excluded.status, evidence_json = excluded.evidence_json,
        last_evidence_at = excluded.last_evidence_at, updated_at = excluded.updated_at`,
    c.id, c.profileKey, c.kind, c.text, c.status, j(c.evidenceRecordIds), c.lastEvidenceAt, c.createdAt, c.updatedAt);
  }
  replaceClaims(profileKey: string, claims: StoredClaim[]): void {
    this.db.run('DELETE FROM model_profile_claims WHERE profile_key = ?', profileKey);
    for (const c of claims) this.upsertClaim(c);
  }
  claimProfileKeys = (): string[] => this.db.all('SELECT DISTINCT profile_key FROM model_profile_claims').map((r) => r.profile_key as string);
  recordProfileKeys = (): string[] => this.db.all("SELECT DISTINCT profile_key FROM field_records WHERE profile_key IS NOT NULL AND status = 'confirmed'").map((r) => r.profile_key as string);

  latestRevision(profileKey: string): number { return Number(this.db.get('SELECT MAX(rev) AS r FROM model_profile_revisions WHERE profile_key = ?', profileKey)?.r ?? 0); }
  insertRevision(r: Omit<StoredRevision, 'rev'>): number {
    const rev = this.latestRevision(r.profileKey) + 1;
    this.db.run('INSERT INTO model_profile_revisions(profile_key, rev, actor, note, task_id, proposal_seq, snapshot_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
      r.profileKey, rev, r.actor, r.note, r.taskId, r.proposalSeq, j(r.snapshot), r.createdAt);
    return rev;
  }
  revision(profileKey: string, rev: number): StoredRevision | null {
    const r = this.db.get('SELECT * FROM model_profile_revisions WHERE profile_key = ? AND rev = ?', profileKey, rev);
    return r ? toRevision(r) : null;
  }
  revisionsOf(profileKey: string): StoredRevision[] {
    return this.db.all('SELECT * FROM model_profile_revisions WHERE profile_key = ? ORDER BY rev DESC', profileKey).map(toRevision);
  }
}
