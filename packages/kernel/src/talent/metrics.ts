import type { Assignment, Seat, TaskId } from '@swarmide/shared';
import type { ModelSegment } from '../db/execution-repo';
import type { Store } from '../db/store';

const inWindow = (t: number, seg: ModelSegment) => t >= seg.startedAt && (seg.endedAt === null || t < seg.endedAt);
/** Prefer explicit turn-pinned segmentId (when it refers to an existing segment); fall back to segment window. */
const belongsTo = (evSegId: string | null | undefined, t: number, seg: ModelSegment, validIds: ReadonlySet<string>) =>
  (evSegId && validIds.has(evSegId) ? evSegId === seg.id : inWindow(t, seg));
const round1 = (n: number) => Math.round(n * 10) / 10;

export function computeSegmentMetrics(
  store: Store,
  taskId: TaskId,
  seat: Seat,
  segment: ModelSegment,
  allSegments: ModelSegment[],
  now: number,
) {
  const windowEnd = segment.endedAt ?? Math.max(now, segment.startedAt);
  const validSegIds = new Set(allSegments.map((s) => s.id));
  const boundaries = allSegments.filter((s) => s.id !== segment.id).map((s) => s.startedAt).concat(segment.startedAt);

  // ---- deliveries authored in this segment (mixed-switch exclusion is per delivery, not whole segment) ----
  const requests = store.execution.seatEventsOfKind(taskId, seat.id, 'review_request');
  const conflicts = store.execution.kernelEventsOfType(taskId, 'integration_conflict');
  const assignments = store.workflow.assignmentsOf(taskId, seat.id);
  const reviewedAssignments: Assignment[] = [];
  let mixedDeliveries = 0, qualityReworkRounds = 0;
  for (const a of assignments) {
    const reqs = requests.filter((r) => r.payload?.assignmentId === a.id);
    if (!reqs.some((r) => belongsTo(r.segmentId, r.createdAt, segment, validSegIds))) continue;
    const allTagged = reqs.every((r) => Boolean(r.segmentId && validSegIds.has(r.segmentId)));
    const isMixed = allTagged
      ? reqs.some((r) => r.segmentId !== segment.id) || a.createdAt < segment.startedAt
      : boundaries.some((b) => b > a.createdAt && b <= Math.max(a.createdAt, ...reqs.map((r) => r.createdAt)));
    if (isMixed) {
      mixedDeliveries++;
      continue;
    }
    reviewedAssignments.push(a);
    const integrationFailures = conflicts.filter((c) => c.payload.assignmentId === a.id).length;
    qualityReworkRounds += Math.max(0, reqs.length - 1 - integrationFailures);
  }

  const reviewed = store.execution.verdictAttributions(taskId, seat.id)
    .some((v) => belongsTo(v.segmentId, v.createdAt, segment, validSegIds));

  const reportsDone = store.execution.seatEventsOfKind(taskId, seat.id, 'agent_message')
    .filter((e) => e.payload?.type === 'report_done' && typeof e.payload.summary === 'string' && e.payload.summary.trim() && belongsTo(e.segmentId, e.createdAt, segment, validSegIds)).length;

  const quotaBlocked = store.execution.kernelEventsOfType(taskId, 'quota_blocked').some((e) => e.payload.seatId === seat.id && inWindow(e.createdAt, segment));

  const activeMs = store.execution.activeWorkMs(taskId, seat.id, segment.startedAt, windowEnd, segment.id);
  return {
    reviewedAssignments,
    substantive: reviewedAssignments.length > 0 || mixedDeliveries > 0 || reviewed || reportsDone > 0,
    reviewOnly: reviewed && reviewedAssignments.length === 0 && reportsDone === 0,
    qualityReworkRounds,
    activeWorkMinutes: activeMs === null ? null : round1(activeMs / 60_000),
    quotaBlocked,
  };
}
