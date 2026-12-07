import {
  type BackendKind, type BoardSeq, type ExpectedFieldRecordDraft, type FieldRecord, type FieldRecordBatchDecision, type FieldRecordBatchDecisionResult, type FieldRecordBatchItemDecision, type FieldRecordId, type FieldRecordListParams, type FieldRecordRevokeResult, type ModelProfileDetail, type ProfileProposalDecisionResult, type ProfileRollbackResult, type RosterMirrorResolveResult, type Seat, type SeatId, type TalentProfileListResult, type TaskId,
} from '@swarmide/shared';
import { FieldRecords } from './field-records';
import type { TalentServiceDeps } from './ports';
import { ProfileClaims } from './profile-claims';

export type { TalentServiceDeps } from './ports';

export class TalentService {
  private readonly records: FieldRecords;
  private readonly claims: ProfileClaims;

  constructor(deps: TalentServiceDeps) {
    this.claims = new ProfileClaims(deps);
    this.records = new FieldRecords(deps, this.claims);
  }

  submitFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) { return this.records.submitFieldRecords(taskId, leadSeat, args); }
  listFieldRecords(params: FieldRecordListParams = {}): FieldRecord[] { return this.records.listFieldRecords(params); }
  decideFieldRecordBatch(params: {
    taskId: TaskId;
    gateSeq: BoardSeq;
    decision?: FieldRecordBatchDecision;
    items?: FieldRecordBatchItemDecision[];
    expectedDrafts?: ExpectedFieldRecordDraft[];
  }): FieldRecordBatchDecisionResult {
    return this.records.decideFieldRecordBatch(params);
  }
  confirmFieldRecord(id: FieldRecordId, edits?: { summary?: string }): FieldRecord { return this.records.confirmFieldRecord(id, edits); }
  userCreateFieldRecord(params: { taskId: TaskId; seatId: SeatId; summary: string; roleCategory?: unknown; confounders?: unknown; segmentId?: string }): FieldRecord {
    return this.records.userCreateFieldRecord(params);
  }
  mcpRevokeFieldRecords(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): FieldRecordRevokeResult {
    return this.records.mcpRevokeFieldRecords(taskId, leadSeat, args);
  }
  revokeFieldRecords(params: { recordIds?: FieldRecordId[]; taskId?: TaskId; reason?: string }): FieldRecordRevokeResult {
    return this.records.revokeFieldRecords(params);
  }
  resolveMirrorConflict(strategy: 'overwrite' | 'import'): RosterMirrorResolveResult { return this.records.resolveMirrorConflict(strategy); }

  proposeProfileUpdate(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) { return this.claims.proposeProfileUpdate(taskId, leadSeat, args); }
  decideProfileProposal(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }): ProfileProposalDecisionResult {
    return this.claims.decideProfileProposal(params);
  }
  rollbackProfileRevision(params: { profileKey: string; rev: number }): ProfileRollbackResult { return this.claims.rollbackProfileRevision(params); }
  listProfiles(): TalentProfileListResult { return this.claims.listProfiles(); }
  getProfile(profileKey: string): ModelProfileDetail { return this.claims.getProfile(profileKey); }
  mcpProfileGet(args: Record<string, unknown>) { return this.claims.mcpProfileGet(args); }
  attachProfiles<T extends { backends: Array<{ backend: BackendKind; models: Array<{ modelId: string }> }> }>(result: T, include: boolean): T {
    return this.claims.attachProfiles(result, include);
  }
}
