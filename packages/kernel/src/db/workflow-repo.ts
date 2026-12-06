import type { ApprovalId, ApprovalRequest, Assignment, AssignmentCheckResult, AssignmentId, AssignmentState, EngineSessionId, ReviewVerdict, SeatId, TaskId } from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';
import { scopedTurnActor } from '../util/turn-scope';

export interface Brainstorm { id: string; taskId: TaskId; topic: string; state: 'open' | 'revealed' | 'cancelled'; createdAt: number; }

const toApproval = (r: Row): ApprovalRequest => ({
  id: r.id, taskId: r.task_id, seatId: r.seat_id, sessionId: r.session_id, backend: r.backend, nativeRequestId: r.native_request_id, kind: r.kind,
  title: r.title, command: r.command ?? null, paths: pj(r.paths_json, []), cwd: r.cwd ?? null, rawInput: pj(r.raw_input_json, null),
  hardGate: r.hard_gate === 1, state: r.state, decidedBy: r.decided_by ?? null, createdAt: r.created_at, decidedAt: r.decided_at ?? null,
});

const toVerdict = (r: Row): ReviewVerdict => ({
  assignmentId: r.assignment_id, taskId: r.task_id, checkerSeatId: r.checker_seat_id, round: r.round, reviewedSha: r.reviewed_sha,
  verdict: r.verdict, blockers: pj(r.blockers_json, []), suggestions: pj(r.suggestions_json, []), createdAt: r.created_at,
});

export class WorkflowRepo {
  constructor(private readonly db: KernelDatabase) {}

  insertAssignment(a: Assignment): void {
    this.db.run(
      'INSERT INTO assignments(id, task_id, seat_id, brief, state, review_round, delivery_sha, depends_on_json, auto_integrate, check_result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      a.id, a.taskId, a.seatId, a.brief, a.state, a.reviewRound, a.deliverySha,
      a.dependsOn !== undefined ? j(a.dependsOn) : null, a.autoIntegrate !== undefined ? (a.autoIntegrate ? 1 : 0) : null,
      a.checkResult !== undefined ? j(a.checkResult) : null, a.createdAt, a.updatedAt,
    );
    for (const c of a.checkerSeatIds) this.db.run('INSERT INTO assignment_checkers(task_id, assignment_id, checker_seat_id) VALUES (?,?,?)', a.taskId, a.id, c);
  }

  assignmentRoundLimit(taskId: TaskId, id: AssignmentId, fallback: number): number {
    const r = this.db.get('SELECT round_limit FROM assignments WHERE task_id = ? AND id = ?', taskId, id);
    return r?.round_limit != null ? Number(r.round_limit) : fallback;
  }
  setAssignmentRoundLimit(taskId: TaskId, id: AssignmentId, limit: number): void { this.db.run('UPDATE assignments SET round_limit = ? WHERE task_id = ? AND id = ?', limit, taskId, id); }
  getAssignment(taskId: TaskId, id: AssignmentId): Assignment | null { const r = this.db.get('SELECT * FROM assignments WHERE task_id = ? AND id = ?', taskId, id); return r ? this.toAssignment(r) : null; }
  assignmentsOf(taskId: TaskId, seatId?: SeatId): Assignment[] {
    return (seatId
      ? this.db.all('SELECT * FROM assignments WHERE task_id = ? AND seat_id = ? ORDER BY created_at, rowid', taskId, seatId)
      : this.db.all('SELECT * FROM assignments WHERE task_id = ? ORDER BY created_at, rowid', taskId)).map((r) => this.toAssignment(r));
  }

  updateAssignment(taskId: TaskId, id: AssignmentId, patch: Partial<Pick<Assignment, 'state' | 'reviewRound' | 'deliverySha' | 'dependsOn' | 'autoIntegrate' | 'checkResult'>>, now: number): void {
    const sets = ['updated_at = ?'], vals: unknown[] = [now];
    if (patch.state !== undefined) { sets.push('state = ?'); vals.push(patch.state); }
    if (patch.reviewRound !== undefined) { sets.push('review_round = ?'); vals.push(patch.reviewRound); }
    if (patch.deliverySha !== undefined) { sets.push('delivery_sha = ?'); vals.push(patch.deliverySha); }
    if (patch.dependsOn !== undefined) { sets.push('depends_on_json = ?'); vals.push(j(patch.dependsOn)); }
    if (patch.autoIntegrate !== undefined) { sets.push('auto_integrate = ?'); vals.push(patch.autoIntegrate ? 1 : 0); }
    if (patch.checkResult !== undefined) { sets.push('check_result_json = ?'); vals.push(j(patch.checkResult)); }
    this.db.run(`UPDATE assignments SET ${sets.join(', ')} WHERE task_id = ? AND id = ?`, ...vals, taskId, id);
  }

  setAssignmentCheckers(taskId: TaskId, id: AssignmentId, checkers: SeatId[]): void {
    this.db.run('DELETE FROM assignment_checkers WHERE task_id = ? AND assignment_id = ?', taskId, id);
    for (const c of checkers) this.db.run('INSERT INTO assignment_checkers(task_id, assignment_id, checker_seat_id) VALUES (?,?,?)', taskId, id, c);
  }

  private toAssignment(r: Row): Assignment {
    const checkers = this.db.all('SELECT checker_seat_id FROM assignment_checkers WHERE task_id = ? AND assignment_id = ?', r.task_id, r.id).map((x) => x.checker_seat_id as SeatId);
    return {
      id: r.id, taskId: r.task_id, seatId: r.seat_id, brief: r.brief, state: r.state as AssignmentState, reviewRound: r.review_round,
      checkerSeatIds: checkers, deliverySha: r.delivery_sha ?? null,
      ...(r.depends_on_json != null ? { dependsOn: pj<AssignmentId[]>(r.depends_on_json, []) } : {}),
      ...(r.auto_integrate === 0 || r.auto_integrate === 1 ? { autoIntegrate: r.auto_integrate === 1 } : {}),
      ...(r.check_result_json != null ? { checkResult: pj<AssignmentCheckResult | null>(r.check_result_json, null) } : {}),
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  /** `counts.raw` is immutable after insert: arbitration later rewrites blockers_json but never this column. */
  insertVerdict(id: string, v: ReviewVerdict, counts?: { raw: number; autoDemoted: number }): void {
    const segId = scopedTurnActor(v.taskId, v.checkerSeatId)?.segmentId ?? null;
    this.db.run('INSERT INTO review_verdicts(id, task_id, assignment_id, checker_seat_id, round, reviewed_sha, verdict, blockers_json, suggestions_json, created_at, raw_blockers_count, auto_demoted_count, segment_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, v.taskId, v.assignmentId, v.checkerSeatId, v.round, v.reviewedSha, v.verdict, j(v.blockers), j(v.suggestions), v.createdAt,
      counts?.raw ?? v.blockers.length, counts?.autoDemoted ?? 0, segId);
  }
  updateVerdictFindings(taskId: TaskId, assignmentId: AssignmentId, checkerSeatId: SeatId, round: number, reviewedSha: string, verdict: 'approve' | 'changes_requested', blockers: ReviewVerdict['blockers'], suggestions: string[]): void {
    this.db.run('UPDATE review_verdicts SET verdict = ?, blockers_json = ?, suggestions_json = ? WHERE task_id = ? AND assignment_id = ? AND checker_seat_id = ? AND round = ? AND reviewed_sha = ?',
      verdict, j(blockers), j(suggestions), taskId, assignmentId, checkerSeatId, round, reviewedSha);
  }
  verdicts(taskId: TaskId, assignmentId: AssignmentId, round?: number): ReviewVerdict[] {
    return (round === undefined
      ? this.db.all('SELECT * FROM review_verdicts WHERE task_id = ? AND assignment_id = ? ORDER BY created_at', taskId, assignmentId)
      : this.db.all('SELECT * FROM review_verdicts WHERE task_id = ? AND assignment_id = ? AND round = ? ORDER BY created_at', taskId, assignmentId, round)).map(toVerdict);
  }
  verdictsByChecker(taskId: TaskId, checker: SeatId): ReviewVerdict[] {
    return this.db.all('SELECT * FROM review_verdicts WHERE task_id = ? AND checker_seat_id = ?', taskId, checker).map(toVerdict);
  }
  hasReviewWaiver(a: Assignment): boolean {
    return Boolean(this.db.get(
      "SELECT 1 FROM board_events WHERE task_id = ? AND kind = 'gate' AND json_extract(payload_json, '$.type') = 'review_escalation' AND json_extract(payload_json, '$.status') = 'resolved' AND json_extract(payload_json, '$.decision') = 'waive' AND json_extract(payload_json, '$.assignmentId') = ? AND json_extract(payload_json, '$.round') = ? AND json_extract(payload_json, '$.reviewedSha') = ? LIMIT 1",
      a.taskId, a.id, a.reviewRound, a.deliverySha,
    ));
  }

  insertBrainstorm(b: Brainstorm, participants: SeatId[]): void {
    this.db.run('INSERT INTO brainstorms(id, task_id, topic, state, created_at) VALUES (?,?,?,?,?)', b.id, b.taskId, b.topic, b.state, b.createdAt);
    for (const p of participants) this.db.run('INSERT INTO brainstorm_entries(brainstorm_id, task_id, seat_id) VALUES (?,?,?)', b.id, b.taskId, p);
  }
  openBrainstorm(taskId: TaskId): Brainstorm | null {
    const r = this.db.get("SELECT * FROM brainstorms WHERE task_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT 1", taskId);
    return r ? { id: r.id, taskId: r.task_id, topic: r.topic, state: r.state, createdAt: r.created_at } : null;
  }
  brainstormEntries(id: string) { return this.db.all('SELECT seat_id, draft, submitted_at FROM brainstorm_entries WHERE brainstorm_id = ? ORDER BY seat_id', id).map((r) => ({ seatId: r.seat_id as SeatId, draft: (r.draft ?? null) as string | null, submittedAt: (r.submitted_at ?? null) as number | null })); }
  submitBrainstorm(id: string, seatId: SeatId, draft: string, now: number): boolean {
    const row = this.db.get('SELECT task_id FROM brainstorms WHERE id = ?', id);
    const segId = row ? (scopedTurnActor(row.task_id as TaskId, seatId)?.segmentId ?? null) : null;
    return Number(this.db.run('UPDATE brainstorm_entries SET draft = ?, submitted_at = ?, segment_id = ? WHERE brainstorm_id = ? AND seat_id = ? AND submitted_at IS NULL', draft, now, segId, id, seatId).changes) > 0;
  }
  setBrainstormState(id: string, state: 'revealed' | 'cancelled', now: number): void { this.db.run('UPDATE brainstorms SET state = ?, revealed_at = ? WHERE id = ?', state, now, id); }

  insertApproval(a: ApprovalRequest): void {
    this.db.run('INSERT INTO approvals(id, task_id, seat_id, session_id, backend, native_request_id, kind, title, command, paths_json, cwd, raw_input_json, hard_gate, state, decided_by, created_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      a.id, a.taskId, a.seatId, a.sessionId, a.backend, a.nativeRequestId, a.kind, a.title, a.command, j(a.paths), a.cwd, j(a.rawInput), a.hardGate ? 1 : 0, a.state, a.decidedBy, a.createdAt, a.decidedAt);
  }
  getApproval(id: ApprovalId): ApprovalRequest | null { const r = this.db.get('SELECT * FROM approvals WHERE id = ?', id); return r ? toApproval(r) : null; }
  decideApproval(id: ApprovalId, state: ApprovalRequest['state'], decidedBy: 'user' | 'policy' | null, now: number, clearHardGate = false): void {
    this.db.run('UPDATE approvals SET state = ?, decided_by = ?, decided_at = ?, hard_gate = CASE WHEN ? THEN 0 ELSE hard_gate END WHERE id = ?',
      state, decidedBy, now, clearHardGate ? 1 : 0, id);
  }
  pendingApprovals(taskId?: TaskId): ApprovalRequest[] {
    return (taskId ? this.db.all("SELECT * FROM approvals WHERE state = 'pending' AND task_id = ? ORDER BY created_at", taskId) : this.db.all("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at")).map(toApproval);
  }
  pendingApprovalsOfSession(sessionId: EngineSessionId): ApprovalRequest[] { return this.db.all("SELECT * FROM approvals WHERE state = 'pending' AND session_id = ?", sessionId).map(toApproval); }
  approvalsOfSeat(taskId: TaskId, seatId: SeatId): ApprovalRequest[] { return this.db.all('SELECT * FROM approvals WHERE task_id = ? AND seat_id = ? ORDER BY created_at', taskId, seatId).map(toApproval); }

  sessionAllow(taskId: TaskId, seatId: SeatId): string[] { return this.db.all('SELECT pattern FROM seat_session_allow WHERE task_id = ? AND seat_id = ? ORDER BY created_at, pattern', taskId, seatId).map((r) => r.pattern as string); }
  taskSessionAllow(taskId: TaskId) { return this.db.all('SELECT seat_id, pattern, created_at FROM seat_session_allow WHERE task_id = ? ORDER BY created_at, seat_id, pattern', taskId).map((r) => ({ seatId: r.seat_id as SeatId, pattern: r.pattern as string, createdAt: r.created_at as number })); }
  removeSessionAllow(taskId: TaskId, seatId: SeatId, pattern: string): void { this.db.run('DELETE FROM seat_session_allow WHERE task_id = ? AND seat_id = ? AND pattern = ?', taskId, seatId, pattern); }
  addSessionAllow(taskId: TaskId, seatId: SeatId, patterns: string[], now: number): void { for (const p of patterns) this.db.run('INSERT OR IGNORE INTO seat_session_allow(task_id, seat_id, pattern, created_at) VALUES (?,?,?,?)', taskId, seatId, p, now); }
}
