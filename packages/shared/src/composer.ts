import type { AbsPath, EpochMs, QueuedMessageId, SeatId, TaskId } from './core';

export type FollowUpMode = 'steer' | 'queue';
export type QueueReason = 'requested' | 'steer_unsupported' | 'turn_not_steerable' | 'behind_queue';

export interface QueuedMessage {
  id: QueuedMessageId;
  taskId: TaskId;
  seatId: SeatId;
  route: ComposerRoute;
  clientMessageId: string;
  text: string;
  mentions: DraftMention[];
  focusSeatId: SeatId | null;
  attachments: DraftAttachment[];
  reason: QueueReason;
  rejections: MentionRejection[];
  sendNowAt: EpochMs | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export type ComposerRoute =
  | { mode: 'direct'; seatId: SeatId }
  | { mode: 'lead'; mentions: SeatId[] }
  | { mode: 'focus'; seatId: SeatId };

export interface DraftMention {
  seatId: SeatId;
  handle: string;
  start: number;
  end: number;
}

export type MentionRejection = {
  seatId: SeatId;
  handle: string;
  reason: 'not_in_task' | 'not_active' | 'dismissed' | 'unknown_seat';
};

export interface DraftAttachment {
  id: string;
  kind: 'image' | 'file';
  name: string;
  path: AbsPath;
  relativePath?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface UserMessagePayload {
  route?: ComposerRoute;
  mentions?: DraftMention[];
  attachments?: DraftAttachment[];
  deliveryMode?: 'steer' | 'queued';
  steerFallback?: boolean;
  queuedAt?: EpochMs;
}
