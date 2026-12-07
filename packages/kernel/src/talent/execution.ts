import type { AssignmentId, ModelRef, ProfileExecutionSlice, ReviewPanelStats, Seat, SeatId, Task, TaskId, TaskMetrics } from '@swarmide/shared';
import type { Store } from '../db/store';
import { canonicalModelId, extractEffortSuffix, roleCategoryOf } from './keys';
import { computeSegmentMetrics } from './metrics';

type ReviewSample = { reviewers: Array<ModelRef | null>; missingVerdicts: number; passed: boolean };

function firstReviews(store: Store, taskId: TaskId): Map<AssignmentId, ReviewSample> {
  const rounds = new Map<AssignmentId, { sha: string; checkers: Set<SeatId>; votes: Map<SeatId, { model: ModelRef | null; passed: boolean }> }>();
  for (const event of store.board.firstReviewEvents(taskId)) {
    const payload = event.payload as { assignmentId: AssignmentId; deliverySha?: string; reviewedSha?: string; verdict?: string };
    if (event.kind === 'review_request' && payload.deliverySha) {
      rounds.set(payload.assignmentId, { sha: payload.deliverySha, checkers: new Set(event.to), votes: new Map() });
      continue;
    }
    const round = rounds.get(payload.assignmentId);
    if (!round || event.from.kind !== 'seat' || !round.checkers.has(event.from.seatId) || payload.reviewedSha !== round.sha) continue;
    const snapshot = event.fromSnapshot;
    const model = snapshot ? {
      backend: snapshot.backend, modelId: canonicalModelId(snapshot.modelId),
      effort: snapshot.effort ?? extractEffortSuffix(snapshot.modelId),
    } : null;
    if (payload.verdict === 'approve' || payload.verdict === 'changes_requested') {
      round.votes.set(event.from.seatId, { model, passed: payload.verdict === 'approve' });
    }
  }
  const samples = new Map<AssignmentId, ReviewSample>();
  for (const [assignmentId, round] of rounds) {
    const votes = [...round.votes.values()];
    if (!votes.length) continue;
    const passed = votes.every((vote) => vote.passed);
    const missingVerdicts = round.checkers.size - votes.length;
    // A pending panel only yields an outcome once it records a blocker or all reviewers approve.
    if (passed && missingVerdicts > 0) continue;
    const reviewers = votes.map((vote) => vote.model).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    samples.set(assignmentId, { reviewers, missingVerdicts, passed });
  }
  return samples;
}

function countReview(target: { firstReview: { passed: number; total: number }; firstReviewByPanel: ReviewPanelStats[] }, sample: ReviewSample): void {
  const { reviewers, missingVerdicts, passed } = sample;
  const key = JSON.stringify(reviewers);
  let panel = target.firstReviewByPanel.find((group) => group.missingVerdicts === missingVerdicts && JSON.stringify(group.reviewers) === key);
  if (!panel) {
    panel = { reviewers, missingVerdicts, passed: 0, total: 0 };
    target.firstReviewByPanel.push(panel);
  }
  panel.total++;
  target.firstReview.total++;
  if (passed) {
    panel.passed++;
    target.firstReview.passed++;
  }
}

export function executionByProfile(store: Store, keys: readonly string[], now: number): Map<string, ProfileExecutionSlice[]> {
  const tasks = new Map<TaskId, Task>();
  const seats = new Map<Seat['id'], { seat: Seat; segments: ReturnType<Store['talent']['segmentsOfSeat']> }>();
  const reviews = new Map<TaskId, ReturnType<typeof firstReviews>>();
  const profiles = new Map<string, Map<string, ProfileExecutionSlice>>();
  for (const sample of store.talent.executionSegments({ profileKeys: keys })) {
    const { segment, finishedTurns, reportedTurns, outputTokens } = sample;
    const task = tasks.get(segment.taskId) ?? store.tasks.getTask(segment.taskId);
    if (!task) continue;
    tasks.set(task.id, task);
    let entry = seats.get(segment.seatId);
    if (!entry) {
      const seat = store.tasks.getSeat(task.id, segment.seatId);
      if (!seat) continue;
      entry = { seat, segments: store.talent.segmentsOfSeat(task.id, seat.id) };
      seats.set(seat.id, entry);
    }
    const observed = computeSegmentMetrics(store, task, entry.seat, segment, entry.segments, now);
    if (!observed.substantive && finishedTurns === 0) continue;
    const { metrics } = observed;
    const roleCategory = metrics.verdictsGiven && !metrics.deliveries && !metrics.reportsDone ? 'review' : roleCategoryOf(entry.seat);
    let group = profiles.get(segment.profileKey);
    if (!group) {
      group = new Map();
      profiles.set(segment.profileKey, group);
    }
    const sliceKey = `${segment.effort ?? ''}:${roleCategory}`;
    let slice = group.get(sliceKey);
    if (!slice) {
      slice = {
        effort: segment.effort, roleCategory, segments: 0, firstReview: { passed: 0, total: 0 }, firstReviewByPanel: [],
        qualityReworkRounds: 0, activeWorkMinutes: null, output: null,
      };
      group.set(sliceKey, slice);
    }
    slice.segments++;
    if (metrics.activeWorkMinutes != null) slice.activeWorkMinutes = (slice.activeWorkMinutes ?? 0) + metrics.activeWorkMinutes;
    if (finishedTurns || reportedTurns) {
      const output = slice.output ??= { tokens: 0, reportedTurns: 0, finishedTurns: 0 };
      output.tokens += outputTokens;
      output.reportedTurns += reportedTurns;
      output.finishedTurns += finishedTurns;
    }
    if (sample.confounded || observed.autoConfounders.length) continue;
    slice.qualityReworkRounds += metrics.qualityReworkRounds ?? 0;
    const samples = reviews.get(task.id) ?? firstReviews(store, task.id);
    reviews.set(task.id, samples);
    for (const assignment of observed.reviewedAssignments) {
      const review = samples.get(assignment.id);
      if (review) countReview(slice, review);
    }
  }
  return new Map([...profiles].map(([key, group]) => [key, [...group.values()]]));
}

export function taskMetrics(store: Store, taskId: TaskId): TaskMetrics {
  const samples = firstReviews(store, taskId);
  const reviewStats = { firstReview: { passed: 0, total: 0 }, firstReviewByPanel: [] as ReviewPanelStats[] };
  let acceptedDeliveries = 0;
  for (const assignment of store.workflow.assignmentsOf(taskId)) {
    const review = samples.get(assignment.id);
    if (!review) continue;
    countReview(reviewStats, review);
    if (assignment.state === 'accepted') acceptedDeliveries++;
  }

  const outputByBackend: TaskMetrics['outputByBackend'] = {};
  for (const sample of store.talent.executionSegments({ taskId })) {
    if (!sample.finishedTurns && !sample.reportedTurns) continue;
    const data = outputByBackend[sample.segment.backend] ??= { tokens: null, reportedTurns: 0, finishedTurns: 0 };
    if (sample.reportedTurns) data.tokens = (data.tokens ?? 0) + sample.outputTokens;
    data.reportedTurns += sample.reportedTurns;
    data.finishedTurns += sample.finishedTurns;
  }
  const recalledEntries = store.talent.kernelEventsOfType(taskId, 'experience_recalled').reduce(
    (sum, event) => sum + (Array.isArray(event.payload.entries) ? event.payload.entries.length : 0), 0,
  );
  return { ...reviewStats, acceptedDeliveries, outputByBackend, mcpCalls: store.tasks.mcpCalls(taskId), recalledEntries };
}
