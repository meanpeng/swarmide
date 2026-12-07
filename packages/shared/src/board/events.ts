/**
 * Contract v5 · BoardEvent as a discriminated union on `kind`, with typed payloads.
 * `board/page` never carries turn steps: agent messages expose `hasSteps` and fetch details via `turn/steps`.
 *
 * This is the wire type of `board/page`, `board/appended` and `board/updated`. The kernel stores looser
 * `BoardRecord` rows and converts them in one place, its board feed projection.
 */
import type { BoardSeq, EpochMs, SeatId, TaskId, TurnId } from '../core';
import type { BoardActor, BoardRecord, TurnCheckpointMarker, TurnMessagePart, UserMessagePayload } from '../domain';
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

export type AgentMessagePayload = TurnMessagePayload | ReportDonePayload;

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
export type BoardEvent =
  | (EventBase & { kind: 'user_message'; payload: UserMessagePayload | null })
  | (EventBase & { kind: 'agent_message'; payload: AgentMessagePayload | null })
  | (EventBase & { kind: 'handoff'; payload: HandoffPayload })
  | (EventBase & { kind: 'review_request'; payload: ReviewRequestPayload })
  | (EventBase & { kind: 'review_verdict'; payload: ReviewVerdictPayload })
  | (EventBase & { kind: 'gate'; payload: GateEventPayload })
  | (EventBase & { kind: 'system'; payload: SystemPayload });

export type BoardEventKind = BoardEvent['kind'];

/**
 * What classification / grouping / routing functions may receive. Taking this type instead of `BoardEvent`
 * makes "decide from body text" a compile error rather than a review comment.
 */
export type BoardEventMeta = BoardEvent extends infer E ? (E extends unknown ? Omit<E, 'body'> : never) : never;
