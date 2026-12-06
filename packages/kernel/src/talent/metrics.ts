import type { FieldRecord, FieldRecordConfounder, ModelSegment, Seat, Task, TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { newId } from '../util/ids';
import { extractEffortSuffix, profileKeyOf } from './keys';

export interface SegmentMetrics {
  metrics: FieldRecord['metrics'];
  /** The segment did substantive work: a delivery that entered review, a verdict, a brainstorm draft or a non-empty report. */
  substantive: boolean;
  /** True only when the segment's sole substantive work was a mid-delivery relay (no clean deliveries/reviews/brainstorms/reports). */
  mixedSwitch: boolean;
  /** Kernel-detected confounders (quota block) merged into every record of this segment. */
  autoConfounders: FieldRecordConfounder[];
}

const inWindow = (t: number, seg: ModelSegment) => t >= seg.startedAt && (seg.endedAt === null || t < seg.endedAt);
/** Prefer explicit turn-pinned segmentId (when it refers to an existing segment); fall back to segment window. */
const belongsTo = (evSegId: string | null | undefined, t: number, seg: ModelSegment, validIds: ReadonlySet<string>) =>
  (evSegId && validIds.has(evSegId) ? evSegId === seg.id : inWindow(t, seg));
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Segments of a seat; seats created before segment tracking get one `legacy` segment covering their whole life. */
export function ensureSegments(store: Store, seat: Seat): ModelSegment[] {
  const existing = store.segmentsOfSeat(seat.taskId, seat.id);
  if (existing.length) return existing;
  const legacy: ModelSegment = {
    id: newId('seg'), taskId: seat.taskId, seatId: seat.id, backend: seat.model.backend, modelId: seat.model.modelId,
    effort: seat.model.effort ?? extractEffortSuffix(seat.model.modelId),
    profileKey: profileKeyOf(seat.model.backend, seat.model.modelId), reason: 'legacy', startedAt: seat.createdAt, endedAt: null,
  };
  store.insertSegment(legacy);
  return [legacy];
}

export interface ActiveTurnSpanRef {
  spanId: string;
  segmentId: string | null;
}

/**
 * Objective kernel metrics for one model segment of one seat. Only facts the kernel recorded are used:
 * review requests, integration conflicts, immutable raw blocker counts, waivers, turn spans and brainstorm drafts.
 */
export function computeSegmentMetrics(
  store: Store,
  task: Task,
  seat: Seat,
  segment: ModelSegment,
  allSegments: ModelSegment[],
  now: number,
  activeSpan?: ActiveTurnSpanRef | null,
): SegmentMetrics {
  const taskId = task.id as TaskId;
  const windowEnd = segment.endedAt ?? Math.max(now, segment.startedAt);
  const validSegIds = new Set(allSegments.map((s) => s.id));
  const boundaries = allSegments.filter((s) => s.id !== segment.id).map((s) => s.startedAt).concat(segment.startedAt);

  // ---- deliveries authored in this segment (mixed-switch exclusion is per delivery, not whole segment) ----
  const requests = store.seatEventsOfKind(taskId, seat.id, 'review_request');
  const conflicts = store.kernelEventsOfType(taskId, 'integration_conflict');
  const assignments = store.assignmentsOf(taskId, seat.id);
  let deliveries = 0, mixedDeliveries = 0, firstPass = 0, rework = 0, conflictRounds = 0, reviewRounds = 0;
  for (const a of assignments) {
    const reqs = requests.filter((r) => r.payload?.assignmentId === a.id);
    if (!reqs.some((r) => belongsTo(r.segmentId, r.createdAt, segment, validSegIds))) continue;
    reviewRounds = Math.max(reviewRounds, a.reviewRound);
    const allTagged = reqs.every((r) => Boolean(r.segmentId && validSegIds.has(r.segmentId)));
    const isMixed = allTagged
      ? reqs.some((r) => r.segmentId !== segment.id) || a.createdAt < segment.startedAt
      : boundaries.some((b) => b > a.createdAt && b <= Math.max(a.createdAt, ...reqs.map((r) => r.createdAt)));
    if (isMixed) {
      mixedDeliveries++;
      continue;
    }
    deliveries++;
    const ic = conflicts.filter((c) => c.payload.assignmentId === a.id).length;
    const rw = Math.max(0, reqs.length - 1 - ic);
    conflictRounds += ic;
    rework += rw;
    if (a.state === 'accepted' && rw === 0) firstPass++;
  }

  // ---- reviews given in this segment ----
  let verdictsGiven = 0, raised = 0, autoDemoted = 0, arbitrated = 0, waived = 0, upheld = 0;
  for (const v of store.verdictStats(taskId, seat.id)) {
    if (!belongsTo(v.segmentId, v.createdAt, segment, validSegIds)) continue;
    verdictsGiven++;
    raised += v.raw;
    autoDemoted += v.autoDemoted;
    arbitrated += Math.max(0, v.raw - v.autoDemoted - v.current);
    if (v.waived) waived += v.current; else upheld += v.current;
  }

  const brainstormDrafts = store.brainstormSubmissions(taskId, seat.id).filter((b) => belongsTo(b.segmentId, b.submittedAt, segment, validSegIds)).length;
  const reportsDone = store.seatEventsOfKind(taskId, seat.id, 'agent_message')
    .filter((e) => e.payload?.type === 'report_done' && typeof e.payload.summary === 'string' && e.payload.summary.trim() && belongsTo(e.segmentId, e.createdAt, segment, validSegIds)).length;

  const autoConfounders: FieldRecordConfounder[] = [];
  const quotaBlocked = store.kernelEventsOfType(taskId, 'quota_blocked').some((e) => e.payload.seatId === seat.id && inWindow(e.createdAt, segment));
  if (quotaBlocked) autoConfounders.push('quota_limit');

  // Extend ONLY the exact live span currently running in this process's TurnStream (never orphan open spans left by a crash).
  const liveSpan = activeSpan && (!activeSpan.segmentId || activeSpan.segmentId === segment.id)
    ? { spanId: activeSpan.spanId, endMs: Math.max(now, segment.startedAt) }
    : null;
  const activeMs = store.activeWorkMs(taskId, seat.id, segment.startedAt, windowEnd, segment.id, liveSpan);

  // Per-segment output tokens tracked at turn_end; only fall back to session window when the seat never switched models.
  const segTokens = store.segmentOutputTokens(segment.id);
  const outputTokens = segTokens !== null
    ? segTokens
    : allSegments.length === 1
      ? store.outputTokensInWindow(taskId, seat.id, segment.startedAt, segment.endedAt ?? Number.MAX_SAFE_INTEGER)
      : null;

  const hasIndependentWork = deliveries > 0 || verdictsGiven > 0 || brainstormDrafts > 0 || reportsDone > 0;
  return {
    metrics: {
      reviewRounds: (deliveries + mixedDeliveries) ? reviewRounds : null,
      blockersRaised: verdictsGiven ? raised : null,
      blockersUpheld: verdictsGiven ? upheld : null,
      wallMinutes: Math.max(0, round1((windowEnd - segment.startedAt) / 60_000)),
      outputTokens,
      deliveries,
      mixedDeliveries,
      firstPassDeliveries: deliveries ? firstPass : null,
      qualityReworkRounds: deliveries ? rework : null,
      integrationConflictRounds: deliveries ? conflictRounds : null,
      blockersAutoDemoted: verdictsGiven ? autoDemoted : null,
      blockersArbitrated: verdictsGiven ? arbitrated : null,
      blockersWaived: verdictsGiven ? waived : null,
      verdictsGiven,
      brainstormDrafts,
      reportsDone,
      activeWorkMinutes: activeMs === null ? null : round1(activeMs / 60_000),
    },
    substantive: hasIndependentWork || mixedDeliveries > 0,
    mixedSwitch: mixedDeliveries > 0 && !hasIndependentWork,
    autoConfounders,
  };
}
