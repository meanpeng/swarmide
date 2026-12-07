/**
 * Contract v5 · per-turn summary projection (table `turn_summaries`, push `turn/summary`).
 * Feeds the single process row per turn (V1 R-UI-1). Step details are fetched lazily via `turn/steps`.
 */
import type { BoardSeq, EpochMs, ExperienceId, SeatId, TaskId, TurnId } from '../core';
import type { StopReason, ToolKind } from '../norm-event';
import type { KernelTurnId } from '../board/common';

export interface TurnFileChange {
  path: string;
  additions: number;
  deletions: number;
  /** File was created during the turn and only seen through the filtered untracked-file delta. */
  untracked?: boolean;
}

/**
 * Changed files are either observed or explicitly unavailable — never a guessed empty list.
 * - `user_workdir`: lead works directly in the user's directory; a repo-wide `git diff` would blame the user's own edits.
 * - `no_checkpoint` / `non_git` / `timeout`: nothing comparable was captured.
 * - `untracked_changed`: a pre-existing untracked file changed without a comparable content snapshot.
 */
export type TurnFiles =
  | { status: 'observed'; items: TurnFileChange[] }
  | { status: 'unavailable'; reason: 'user_workdir' | 'no_checkpoint' | 'non_git' | 'timeout' | 'untracked_changed' };

export interface TurnSummary {
  taskId: TaskId;
  kernelTurnId: KernelTurnId;
  nativeTurnId: TurnId | null;
  seatId: SeatId;
  startedAt: EpochMs;
  endedAt: EpochMs | null;
  durationMs: number | null;
  stopReason: StopReason | null;
  thoughtMs: number;
  /** Counted over every item of the turn (segments interleave with running tools; never truncated by max itemId). */
  tools: Partial<Record<ToolKind, number>>;
  failedTools: number;
  files: TurnFiles;
  recalledExperienceIds: ExperienceId[];
  recordedExperienceIds: ExperienceId[];
  autoApprovals: number;
  triggerSeqs: BoardSeq[];
  answerSeq: BoardSeq | null;
  updatedAt: EpochMs;
}
