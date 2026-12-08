import type {
  EpochMs, MemberId, ModelRef, PermissionProfile, RosterChangeGatePayload, SeatAccess, SeatId, SeatLifecycle,
} from '@swarmide/shared';

export interface RosterChangeSeatFingerprint {
  seatId: SeatId;
  handle: string;
  lifecycle: SeatLifecycle;
  ephemeral: boolean;
  access: SeatAccess;
  permission: PermissionProfile;
  model: ModelRef;
  charterHash: string;
  rosterUpdatedAt: EpochMs | null;
  memberId?: MemberId | null;
  checks?: SeatId[];
}

export interface StoredRosterChangeGate extends RosterChangeGatePayload {
  fingerprints: RosterChangeSeatFingerprint[];
}

export function withoutRosterFingerprints(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.type !== 'roster_change' || !Object.hasOwn(payload, 'fingerprints')) return payload;
  const { fingerprints: _, ...detail } = payload;
  return detail;
}
