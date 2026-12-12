import { ROLE_CATEGORY_LABEL } from '@swarmide/shared';
import type {
  AssignmentId,
  ModelRef,
  ModelScorecard,
  ModelExecutionSlice,
  ReviewPanelStats,
  Seat,
  SeatId,
  Task,
  TaskId,
  TaskMetrics,
} from '@swarmide/shared';
import type { Store } from '../db/store';
import { canonicalModelId, extractEffortSuffix, parseProfileKey } from '../util/model-keys';
import { computeSegmentMetrics } from './metrics';

type ReviewSample = { reviewers: Array<ModelRef | null>; missingVerdicts: number; passed: boolean };

function firstReviews(store: Store, taskId: TaskId): Map<AssignmentId, ReviewSample> {
  const rounds = new Map<
    AssignmentId,
    { sha: string; checkers: Set<SeatId>; votes: Map<SeatId, { model: ModelRef | null; passed: boolean }> }
  >();
  for (const event of store.board.firstReviewEvents(taskId)) {
    const payload = event.payload as { assignmentId: AssignmentId; deliverySha?: string; reviewedSha?: string; verdict?: string };
    if (event.kind === 'review_request' && payload.deliverySha) {
      rounds.set(payload.assignmentId, { sha: payload.deliverySha, checkers: new Set(event.to), votes: new Map() });
      continue;
    }
    const round = rounds.get(payload.assignmentId);
    if (!round || event.from.kind !== 'seat' || !round.checkers.has(event.from.seatId) || payload.reviewedSha !== round.sha) continue;
    const snapshot = event.fromSnapshot;
    const model = snapshot
      ? {
          backend: snapshot.backend,
          modelId: canonicalModelId(snapshot.modelId),
          effort: snapshot.effort ?? extractEffortSuffix(snapshot.modelId),
        }
      : null;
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

function countReview(
  target: { firstReview: { passed: number; total: number }; firstReviewByPanel: ReviewPanelStats[] },
  sample: ReviewSample,
): void {
  const { reviewers, missingVerdicts, passed } = sample;
  const key = JSON.stringify(reviewers);
  let panel = target.firstReviewByPanel.find(
    (group) => group.missingVerdicts === missingVerdicts && JSON.stringify(group.reviewers) === key,
  );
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

export function executionByProfile(store: Store, keys: readonly string[] | undefined, now: number): Map<string, ModelExecutionSlice[]> {
  const tasks = new Map<TaskId, Task>();
  const seats = new Map<Seat['id'], { seat: Seat; segments: ReturnType<Store['execution']['segmentsOfSeat']> }>();
  const reviews = new Map<TaskId, ReturnType<typeof firstReviews>>();
  const profiles = new Map<string, Map<string, ModelExecutionSlice>>();
  for (const sample of store.execution.executionSegments({ profileKeys: keys })) {
    const { segment, finishedTurns, reportedTurns, outputTokens } = sample;
    const task = tasks.get(segment.taskId) ?? store.tasks.getTask(segment.taskId);
    if (!task) continue;
    tasks.set(task.id, task);
    let entry = seats.get(segment.seatId);
    if (!entry) {
      const seat = store.tasks.getSeat(task.id, segment.seatId);
      if (!seat) continue;
      entry = { seat, segments: store.execution.segmentsOfSeat(task.id, seat.id) };
      seats.set(seat.id, entry);
    }
    const observed = computeSegmentMetrics(store, task.id, entry.seat, segment, entry.segments, now);
    if (!observed.substantive && finishedTurns === 0) continue;
    const { roleCategory } = segment;
    let group = profiles.get(segment.profileKey);
    if (!group) {
      group = new Map();
      profiles.set(segment.profileKey, group);
    }
    const sliceKey = `${segment.effort ?? ''}:${roleCategory}`;
    let slice = group.get(sliceKey);
    if (!slice) {
      slice = {
        effort: segment.effort,
        roleCategory,
        segments: 0,
        firstReview: { passed: 0, total: 0 },
        firstReviewByPanel: [],
        qualityReworkRounds: 0,
        activeWorkMinutes: null,
        output: null,
      };
      group.set(sliceKey, slice);
    }
    slice.segments++;
    if (observed.activeWorkMinutes != null) slice.activeWorkMinutes = (slice.activeWorkMinutes ?? 0) + observed.activeWorkMinutes;
    if (finishedTurns || reportedTurns) {
      const output = (slice.output ??= { tokens: null, reportedTurns: 0, finishedTurns: 0 });
      if (reportedTurns) output.tokens = (output.tokens ?? 0) + outputTokens;
      output.reportedTurns += reportedTurns;
      output.finishedTurns += finishedTurns;
    }
    if (observed.quotaBlocked) continue;
    slice.qualityReworkRounds += observed.qualityReworkRounds;
    const samples = reviews.get(task.id) ?? firstReviews(store, task.id);
    reviews.set(task.id, samples);
    for (const assignment of observed.reviewedAssignments) {
      const review = samples.get(assignment.id);
      if (review) countReview(slice, review);
    }
  }
  return new Map([...profiles].map(([key, group]) => [key, [...group.values()]]));
}

export function modelScorecards(store: Store, now: number): ModelScorecard[] {
  return [...executionByProfile(store, undefined, now)]
    .flatMap(([profileKey, slices]) => {
      const model = parseProfileKey(profileKey);
      return model ? [{ profileKey, backend: model.backend, modelId: model.canonicalModelId, slices }] : [];
    })
    .sort((a, b) => a.profileKey.localeCompare(b.profileKey));
}

export function taskMetrics(store: Store, taskId: TaskId): TaskMetrics {
  const samples = firstReviews(store, taskId);
  const reviewStats = { firstReview: { passed: 0, total: 0 }, firstReviewByPanel: [] as ReviewPanelStats[] };
  let acceptedDeliveries = 0;
  for (const assignment of store.workflow.assignmentsOf(taskId)) {
    if (assignment.state === 'accepted') acceptedDeliveries++;
    const review = samples.get(assignment.id);
    if (review) countReview(reviewStats, review);
  }

  const outputByBackend: TaskMetrics['outputByBackend'] = {};
  for (const sample of store.execution.executionSegments({ taskId })) {
    if (!sample.finishedTurns && !sample.reportedTurns) continue;
    const data = (outputByBackend[sample.segment.backend] ??= { tokens: null, reportedTurns: 0, finishedTurns: 0 });
    if (sample.reportedTurns) data.tokens = (data.tokens ?? 0) + sample.outputTokens;
    data.reportedTurns += sample.reportedTurns;
    data.finishedTurns += sample.finishedTurns;
  }
  const recalledEntries = store.execution
    .kernelEventsOfType(taskId, 'experience_recalled')
    .reduce((sum, event) => sum + (Array.isArray(event.payload.entries) ? event.payload.entries.length : 0), 0);
  return { ...reviewStats, acceptedDeliveries, outputByBackend, mcpCalls: store.tasks.mcpCalls(taskId), recalledEntries };
}

/** Compact resource-query summary. Full reviewer groups are read on demand. */
export function scorecardSummary(slices: readonly ModelExecutionSlice[]): string {
  if (!slices.length) return '暂无执行样本';
  const [sample, ...other] = [...slices].sort((a, b) => b.segments - a.segments);
  const head = sample!;
  const first =
    head.firstReview.total > 0 ? `首审 ${head.firstReview.passed}/${head.firstReview.total}，返工 ${head.qualityReworkRounds}` : '暂无首审';
  const output = head.output?.reportedTurns
    ? `，输出 ${head.output.tokens} tokens (${head.output.reportedTurns}/${head.output.finishedTurns} 回合)`
    : '';
  return `${ROLE_CATEGORY_LABEL[head.roleCategory]}/${head.effort ?? '默认'} · ${head.segments} 段 · ${first}${output}${other.length ? ` · 另 ${other.length} 组见详情` : ''}`;
}
