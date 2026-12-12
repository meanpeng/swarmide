import type {
  ApprovalId,
  ApprovalRequest,
  ArbitrationDecision,
  Assignment,
  AssignmentId,
  AssignmentState,
  EngineSessionId,
  ReviewEscalationDecision,
  ReviewVerdict,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';
import { eventKey, PAYLOAD_TYPE } from './payload-keys';
import { KernelError } from '../errors';
import { canTransitionAssignment } from '../util/assignment-transitions';
import { scopedTurnActor } from '../util/turn-scope';

/** Decisions that accept a review round despite blockers: the user waives an escalation, or the lead accepts in arbitration. */
const WAIVER: { escalation: ReviewEscalationDecision; arbitration: ArbitrationDecision } = { escalation: 'waive', arbitration: 'accept' };

const toApproval = (r: Row): ApprovalRequest => ({
  id: r.id,
  taskId: r.task_id,
  seatId: r.seat_id,
  sessionId: r.session_id,
  backend: r.backend,
  nativeRequestId: r.native_request_id,
  kind: r.kind,
  title: r.title,
  command: r.command ?? null,
  paths: pj(r.paths_json, []),
  cwd: r.cwd ?? null,
  rawInput: pj(r.raw_input_json, null),
  hardGate: r.hard_gate === 1,
  state: r.state,
  decidedBy: r.decided_by ?? null,
  createdAt: r.created_at,
  decidedAt: r.decided_at ?? null,
});

const toVerdict = (r: Row): ReviewVerdict => ({
  assignmentId: r.assignment_id,
  taskId: r.task_id,
  checkerSeatId: r.checker_seat_id,
  round: r.round,
  reviewedSha: r.reviewed_sha,
  verdict: r.verdict,
  blockers: pj(r.blockers_json, []),
  suggestions: pj(r.suggestions_json, []),
  createdAt: r.created_at,
});

export class WorkflowRepo {
  constructor(private readonly db: KernelDatabase) {}

  insertAssignment(a: Omit<Assignment, 'reopenCount'> & { reopenCount?: number }): void {
    this.db.run(
      'INSERT INTO assignments(id, task_id, seat_id, title, brief, state, review_round, delivery_sha, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      a.id,
      a.taskId,
      a.seatId,
      a.title,
      a.brief,
      a.state,
      a.reviewRound,
      a.deliverySha,
      a.createdAt,
      a.updatedAt,
    );
    for (const c of a.checkerSeatIds)
      this.db.run('INSERT INTO assignment_checkers(task_id, assignment_id, checker_seat_id) VALUES (?,?,?)', a.taskId, a.id, c);
    this.db.changed({ kind: 'assignment', taskId: a.taskId, id: a.id });
  }

  assignmentRoundLimit(taskId: TaskId, id: AssignmentId, fallback: number): number {
    const r = this.db.get('SELECT round_limit FROM assignments WHERE task_id = ? AND id = ?', taskId, id);
    return r?.round_limit != null ? Number(r.round_limit) : fallback;
  }
  setAssignmentRoundLimit(taskId: TaskId, id: AssignmentId, limit: number): void {
    this.db.run('UPDATE assignments SET round_limit = ? WHERE task_id = ? AND id = ?', limit, taskId, id);
  }
  /** An arbitration reopen: one more round than the current one, and one more reopen used. */
  recordReopen(taskId: TaskId, id: AssignmentId, nextRound: number, defaultLimit: number): void {
    this.db.run(
      'UPDATE assignments SET round_limit = MAX(COALESCE(round_limit, ?), ?), reopen_count = reopen_count + 1 WHERE task_id = ? AND id = ?',
      defaultLimit,
      nextRound,
      taskId,
      id,
    );
  }
  /** Counts a lead turn that ended while the assignment was arbitrating; returns the new count. */
  bumpArbitrationNudges(taskId: TaskId, id: AssignmentId): number {
    this.db.run('UPDATE assignments SET arbitration_nudges = arbitration_nudges + 1 WHERE task_id = ? AND id = ?', taskId, id);
    return Number(
      this.db.get('SELECT arbitration_nudges FROM assignments WHERE task_id = ? AND id = ?', taskId, id)?.arbitration_nudges ?? 0,
    );
  }
  getAssignment(taskId: TaskId, id: AssignmentId): Assignment | null {
    const r = this.db.get('SELECT * FROM assignments WHERE task_id = ? AND id = ?', taskId, id);
    return r ? this.toAssignment(r) : null;
  }
  assignmentsOf(taskId: TaskId, seatId?: SeatId): Assignment[] {
    return this.readAssignments(taskId, seatId);
  }

  assignmentsByIds(taskId: TaskId, ids: ReadonlySet<AssignmentId>): Assignment[] {
    return this.readAssignments(taskId, undefined, ids);
  }

  private readAssignments(taskId: TaskId, seatId?: SeatId, ids?: ReadonlySet<AssignmentId>) {
    const params = ids ? [JSON.stringify([...ids])] : [];
    const assignments = this.db.all(
      `SELECT * FROM assignments WHERE task_id=? ${seatId ? 'AND seat_id=?' : ''} ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY created_at,rowid`,
      taskId,
      ...(seatId ? [seatId] : params),
    );
    const checkers = new Map<AssignmentId, SeatId[]>();
    for (const row of this.db.all(
      `SELECT assignment_id, checker_seat_id FROM assignment_checkers WHERE task_id = ? ${ids ? 'AND assignment_id IN (SELECT value FROM json_each(?))' : ''}`,
      taskId,
      ...params,
    )) {
      const list = checkers.get(row.assignment_id) ?? [];
      list.push(row.checker_seat_id);
      checkers.set(row.assignment_id, list);
    }
    return assignments.map((row) => this.toAssignment(row, checkers.get(row.id) ?? []));
  }

  updateAssignment(
    taskId: TaskId,
    id: AssignmentId,
    patch: Partial<Pick<Assignment, 'state' | 'reviewRound' | 'deliverySha'>>,
    now: number,
  ): void {
    let from: AssignmentState | undefined;
    if (patch.state !== undefined) {
      from = this.db.get('SELECT state FROM assignments WHERE task_id = ? AND id = ?', taskId, id)?.state as AssignmentState | undefined;
      if (from === undefined) throw new KernelError('not_found', `assignment ${id} not found`);
      if (!canTransitionAssignment(from, patch.state)) throw new KernelError('conflict', `派工单 ${id} 不能从 ${from} 变为 ${patch.state}`);
    }
    this.db.patch(
      'assignments',
      {
        updated_at: now,
        state: patch.state,
        review_round: patch.reviewRound,
        delivery_sha: patch.deliverySha,
      },
      'task_id = ? AND id = ?',
      taskId,
      id,
    );
    // Overdue counting belongs to one arbitration episode: any real state change starts it over.
    if (patch.state !== undefined && patch.state !== from)
      this.db.run('UPDATE assignments SET arbitration_nudges = 0 WHERE task_id = ? AND id = ?', taskId, id);
    this.db.changed({ kind: 'assignment', taskId, id });
  }

  setAssignmentCheckers(taskId: TaskId, id: AssignmentId, checkers: SeatId[]): void {
    this.db.run('DELETE FROM assignment_checkers WHERE task_id = ? AND assignment_id = ?', taskId, id);
    for (const c of checkers)
      this.db.run('INSERT INTO assignment_checkers(task_id, assignment_id, checker_seat_id) VALUES (?,?,?)', taskId, id, c);
    this.db.changed({ kind: 'assignment', taskId, id });
  }

  private toAssignment(
    r: Row,
    checkers = this.db
      .all('SELECT checker_seat_id FROM assignment_checkers WHERE task_id = ? AND assignment_id = ?', r.task_id, r.id)
      .map((x) => x.checker_seat_id as SeatId),
  ): Assignment {
    return {
      id: r.id,
      taskId: r.task_id,
      seatId: r.seat_id,
      title: r.title,
      brief: r.brief,
      state: r.state as AssignmentState,
      reviewRound: r.review_round,
      reopenCount: Number(r.reopen_count ?? 0),
      checkerSeatIds: checkers,
      deliverySha: r.delivery_sha ?? null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  /** `counts.raw` is immutable after insert: arbitration later rewrites blockers_json but never this column. */
  insertVerdict(id: string, v: ReviewVerdict, counts?: { raw: number; autoDemoted: number }): void {
    const segId = scopedTurnActor(v.taskId, v.checkerSeatId)?.segmentId ?? null;
    this.db.run(
      'INSERT INTO review_verdicts(id, task_id, assignment_id, checker_seat_id, round, reviewed_sha, verdict, blockers_json, suggestions_json, created_at, raw_blockers_count, auto_demoted_count, segment_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      v.taskId,
      v.assignmentId,
      v.checkerSeatId,
      v.round,
      v.reviewedSha,
      v.verdict,
      j(v.blockers),
      j(v.suggestions),
      v.createdAt,
      counts?.raw ?? v.blockers.length,
      counts?.autoDemoted ?? 0,
      segId,
    );
    this.db.changed({ kind: 'assignment', taskId: v.taskId, id: v.assignmentId });
  }
  updateVerdictFindings(
    taskId: TaskId,
    assignmentId: AssignmentId,
    checkerSeatId: SeatId,
    round: number,
    reviewedSha: string,
    verdict: 'approve' | 'changes_requested',
    blockers: ReviewVerdict['blockers'],
    suggestions: string[],
  ): void {
    this.db.run(
      'UPDATE review_verdicts SET verdict = ?, blockers_json = ?, suggestions_json = ? WHERE task_id = ? AND assignment_id = ? AND checker_seat_id = ? AND round = ? AND reviewed_sha = ?',
      verdict,
      j(blockers),
      j(suggestions),
      taskId,
      assignmentId,
      checkerSeatId,
      round,
      reviewedSha,
    );
    this.db.changed({ kind: 'assignment', taskId, id: assignmentId });
  }
  verdicts(taskId: TaskId, assignmentId: AssignmentId, round?: number): ReviewVerdict[] {
    return (
      round === undefined
        ? this.db.all('SELECT * FROM review_verdicts WHERE task_id = ? AND assignment_id = ? ORDER BY created_at', taskId, assignmentId)
        : this.db.all(
            'SELECT * FROM review_verdicts WHERE task_id = ? AND assignment_id = ? AND round = ? ORDER BY created_at',
            taskId,
            assignmentId,
            round,
          )
    ).map(toVerdict);
  }
  verdictDemotions(taskId: TaskId, ids: ReadonlySet<AssignmentId>) {
    return this.db
      .all(
        `SELECT assignment_id, round, checker_seat_id, reviewed_sha, created_at, auto_demoted_count
      FROM review_verdicts WHERE task_id = ? AND auto_demoted_count > 0
      AND assignment_id IN (SELECT value FROM json_each(?))`,
        taskId,
        JSON.stringify([...ids]),
      )
      .map((r) => ({
        assignmentId: r.assignment_id,
        round: r.round,
        checkerSeatId: r.checker_seat_id,
        reviewedSha: r.reviewed_sha,
        createdAt: r.created_at,
        count: r.auto_demoted_count,
      }));
  }
  verdictsOfTask(taskId: TaskId, ids?: ReadonlySet<AssignmentId>): ReviewVerdict[] {
    return this.db
      .all(
        `SELECT * FROM review_verdicts WHERE task_id = ? ${ids ? 'AND assignment_id IN (SELECT value FROM json_each(?))' : ''} ORDER BY created_at,rowid`,
        taskId,
        ...(ids ? [JSON.stringify([...ids])] : []),
      )
      .map(toVerdict);
  }
  verdictsByChecker(taskId: TaskId, checker: SeatId): ReviewVerdict[] {
    return this.db.all('SELECT * FROM review_verdicts WHERE task_id = ? AND checker_seat_id = ?', taskId, checker).map(toVerdict);
  }
  /** The user (needs_user → waive) or the lead (arbitrate accept) accepted this exact round despite blockers. */
  hasReviewWaiver(a: Assignment): boolean {
    return Boolean(
      this.db.get(
        `SELECT 1 FROM gates WHERE task_id = ? AND kind = 'review_escalation' AND status = 'resolved'
         AND json_extract(state_json, '$.decision') = ? AND json_extract(state_json, '$.assignmentId') = ?
         AND json_extract(state_json, '$.round') = ? AND json_extract(state_json, '$.reviewedSha') = ? LIMIT 1`,
        a.taskId,
        WAIVER.escalation,
        a.id,
        a.reviewRound,
        a.deliverySha,
      ) ??
      this.db.get(
        `SELECT 1 FROM board_events WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
         AND json_extract(payload_json, '$.decision') = ? AND json_extract(payload_json, '$.assignmentId') = ?
         AND json_extract(payload_json, '$.round') = ? AND json_extract(payload_json, '$.reviewedSha') IS ? LIMIT 1`,
        a.taskId,
        ...eventKey('system:arbitration_decision'),
        WAIVER.arbitration,
        a.id,
        a.reviewRound,
        a.deliverySha,
      ),
    );
  }

  insertApproval(a: ApprovalRequest): void {
    this.db.run(
      'INSERT INTO approvals(id, task_id, seat_id, session_id, backend, native_request_id, kind, title, command, paths_json, cwd, raw_input_json, hard_gate, state, decided_by, created_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      a.id,
      a.taskId,
      a.seatId,
      a.sessionId,
      a.backend,
      a.nativeRequestId,
      a.kind,
      a.title,
      a.command,
      j(a.paths),
      a.cwd,
      j(a.rawInput),
      a.hardGate ? 1 : 0,
      a.state,
      a.decidedBy,
      a.createdAt,
      a.decidedAt,
    );
    this.db.changed({ kind: 'attention', taskId: a.taskId });
  }
  getApproval(id: ApprovalId): ApprovalRequest | null {
    const r = this.db.get('SELECT * FROM approvals WHERE id = ?', id);
    return r ? toApproval(r) : null;
  }
  decideApproval(
    id: ApprovalId,
    state: ApprovalRequest['state'],
    decidedBy: 'user' | 'policy' | null,
    now: number,
    clearHardGate = false,
  ): void {
    const row = this.db.get(
      'UPDATE approvals SET state = ?, decided_by = ?, decided_at = ?, hard_gate = CASE WHEN ? THEN 0 ELSE hard_gate END WHERE id = ? RETURNING task_id',
      state,
      decidedBy,
      now,
      clearHardGate ? 1 : 0,
      id,
    );
    if (row) this.db.changed({ kind: 'attention', taskId: row.task_id });
  }
  pendingApprovals(taskId?: TaskId | readonly TaskId[]): ApprovalRequest[] {
    return (
      typeof taskId === 'string'
        ? this.db.all("SELECT * FROM approvals WHERE state = 'pending' AND task_id = ? ORDER BY created_at", taskId)
        : taskId
          ? this.db.all(
              "SELECT * FROM approvals WHERE state='pending' AND task_id IN (SELECT value FROM json_each(?)) ORDER BY created_at",
              j(taskId),
            )
          : this.db.all("SELECT * FROM approvals WHERE state = 'pending' ORDER BY created_at")
    ).map(toApproval);
  }
  pendingApprovalsOfSession(sessionId: EngineSessionId): ApprovalRequest[] {
    return this.db.all("SELECT * FROM approvals WHERE state = 'pending' AND session_id = ?", sessionId).map(toApproval);
  }
  approvalsOfSeat(taskId: TaskId, seatId: SeatId): ApprovalRequest[] {
    return this.db.all('SELECT * FROM approvals WHERE task_id = ? AND seat_id = ? ORDER BY created_at', taskId, seatId).map(toApproval);
  }

  sessionAllow(taskId: TaskId, seatId: SeatId): string[] {
    return this.db
      .all('SELECT pattern FROM seat_session_allow WHERE task_id = ? AND seat_id = ? ORDER BY created_at, pattern', taskId, seatId)
      .map((r) => r.pattern as string);
  }
  taskSessionAllow(taskId: TaskId) {
    return this.db
      .all('SELECT seat_id, pattern, created_at FROM seat_session_allow WHERE task_id = ? ORDER BY created_at, seat_id, pattern', taskId)
      .map((r) => ({ seatId: r.seat_id as SeatId, pattern: r.pattern as string, createdAt: r.created_at as number }));
  }
  removeSessionAllow(taskId: TaskId, seatId: SeatId, pattern: string): void {
    this.db.run('DELETE FROM seat_session_allow WHERE task_id = ? AND seat_id = ? AND pattern = ?', taskId, seatId, pattern);
  }
  addSessionAllow(taskId: TaskId, seatId: SeatId, patterns: string[], now: number): void {
    for (const p of patterns)
      this.db.run(
        'INSERT OR IGNORE INTO seat_session_allow(task_id, seat_id, pattern, created_at) VALUES (?,?,?,?)',
        taskId,
        seatId,
        p,
        now,
      );
  }
}
