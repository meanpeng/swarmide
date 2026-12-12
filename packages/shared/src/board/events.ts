/**
 * Contract v5 · BoardEvent as a discriminated union on `kind`, with typed payloads.
 * `board/page` never carries turn steps: agent messages expose `hasSteps` and fetch details via `turn/steps`.
 *
 * This is the wire type of `board/page`, `board/appended` and `board/updated`. The kernel stores looser
 * `BoardRecord` rows and converts them in one place, its board feed projection.
 */
import type { BoardSeq, EpochMs, SeatId, TaskId, TurnId } from '../core';
import type { BoardActor, BoardEventKind, BoardRecord } from './record';
import type { UserMessagePayload } from '../composer';
import type { TurnCheckpointMarker, TurnMessagePart } from '../turn';
import type { StopReason } from '../norm-event';
import type { HandoffPayload, ReportDonePayload, ReviewRequestPayload, ReviewVerdictPayload } from './collab';
import type { KernelTurnId } from './common';
import type { GateEventPayload } from './gates';
import type { SystemPayload } from './system';

export interface TurnMessagePayload {
  type: 'turn_message';
  /** Steps exist for this message; fetch them with `turn/steps`. */
  hasSteps: boolean;
  /** Text and work ranges in order: text ranges index `body`, work ranges index this event's steps. */
  parts: TurnMessagePart[];
  /** True when this message is one flushed segment of a longer turn. */
  segment?: boolean;
  /** Stable item ids flushed into this message, for exact live-stream de-duplication. */
  flushedItemIds?: string[];
  /** Board messages whose delivery started this turn. */
  triggerSeqs?: BoardSeq[];
  turnEnd?: { stopReason: StopReason; durationMs: number | null };
  checkpoint?: TurnCheckpointMarker;
}

/** A seat's report of a problem with the task setup or environment, collected for harness review. */
export interface HarnessIssuePayload {
  type: 'harness_issue';
}

export type AgentMessagePayload = TurnMessagePayload | ReportDonePayload | HarnessIssuePayload;

/** Current command lifecycle derived from the persisted request, claim and response. */
export type CommandRequestState = { asOfSeq: BoardSeq } & (
  | { status: 'pending' | 'running' | 'denied' | 'refused' | 'unknown' | 'timed_out' }
  | { status: 'completed'; exitCode: number | null }
);

interface EventBase {
  taskId: TaskId;
  seq: BoardSeq;
  from: BoardActor;
  to: SeatId[];
  /** Display text only. Classification, grouping and routing must not read it (AGENTS.md · UI 契约). */
  body: string;
  refs: BoardSeq[];
  fromSnapshot: BoardRecord['fromSnapshot'];
  /** Kernel turn this event belongs to, when any. */
  kernelTurnId: KernelTurnId | null;
  /** Engine-native turn id; informational, may be null. */
  turnId: TurnId | null;
  createdAt: EpochMs;
}

/** `null` payloads: plain user messages without attachments, and member posts without a typed payload. */
type Variant<K extends BoardEventKind, P> = EventBase & { kind: K; payload: P };

export type BoardEvent =
  | Variant<'user_message', UserMessagePayload | null>
  | Variant<'agent_message', AgentMessagePayload | null>
  | Variant<'handoff', HandoffPayload>
  | Variant<'review_request', ReviewRequestPayload>
  | Variant<'review_verdict', ReviewVerdictPayload>
  | Variant<'gate', GateEventPayload>
  | (Variant<'system', SystemPayload> & { commandState?: CommandRequestState });

/**
 * What classification / grouping / routing functions may receive. Taking this type instead of `BoardEvent`
 * makes "decide from body text" a compile error rather than a review comment.
 */
export type BoardEventMeta = BoardEvent extends infer E ? (E extends unknown ? Omit<E, 'body'> : never) : never;
