import type { AssignmentId, BoardSeq, FieldRecord, ModelRef, PermissionProfile, Seat, StaffingRow } from '@swarmide/shared';
import type { Orchestrator } from '../../src/orchestrator/orchestrator';
import type { TalentService } from '../../src/talent/service';

type Assigned = { assignment: { id: AssignmentId } };
type Delivered = { deliverySha: string };
type Caller = Parameters<Orchestrator['handleMcpTool']>[0];

export const CODEX_LEAD: Readonly<ModelRef> = Object.freeze({ backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' });

export async function createTalentTask(
  orch: Orchestrator,
  title: string,
  projectDir: string | null = null,
  permission: PermissionProfile = 'full_access',
  lead: ModelRef = { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' },
) {
  const snapshot = await orch.createTask({ title, projectDir, lead, permission });
  const leadCtx = { taskId: snapshot.task.id, seatId: snapshot.task.leadSeatId, role: 'lead' as const };
  return { ...snapshot, leadCtx };
}

export function seatSpec(
  handle: string,
  responsibility: string,
  model: ModelRef,
  access: StaffingRow['access'] = 'read',
  checks: string[] = [],
): StaffingRow {
  return {
    handle, model, access, checks, candidateId: null,
    charter: { responsibility, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
    permission: access === 'read' ? 'read_only' : 'auto_edit',
  };
}

export function proposeTalentStaffing<Result extends { seats: Seat[] } | { proposalSeq: BoardSeq } = { seats: Seat[] }>(orch: Orchestrator, lead: Caller, rows: StaffingRow[]) {
  // The lead's permission selects either immediate staffing or a pending proposal.
  return orch.handleMcpTool(lead, 'propose_staffing', { rows }) as Promise<Result>;
}

export function assignDelivery(orch: Orchestrator, lead: Caller, seatHandle: string, brief: string, checkers: string[]) {
  return orch.handleMcpTool(lead, 'assign', { seatHandle, brief, checkers }) as Promise<Assigned>;
}

export function submitDelivery(orch: Orchestrator, author: Caller, { assignment }: Assigned, summary: string) {
  return orch.handleMcpTool(author, 'submit_for_review', { assignmentId: assignment.id, summary }) as Promise<Delivered>;
}

export function approveDelivery(orch: Orchestrator, reviewer: Caller, { assignment }: Assigned, round: number, delivery: Delivered) {
  return orch.handleMcpTool(reviewer, 'review_verdict', {
    assignmentId: assignment.id, round, reviewedSha: delivery.deliverySha, verdict: 'approve', blockers: [], suggestions: [],
  });
}

type RecordInput = Pick<FieldRecord, 'seatHandle' | 'summary'> & Partial<Pick<FieldRecord, 'segmentId' | 'roleCategory' | 'confounders'>>;

export function submitRecords(orch: Orchestrator, lead: Caller, records: RecordInput[]) {
  return orch.handleMcpTool(lead, 'submit_field_records', { records }) as Promise<ReturnType<TalentService['submitFieldRecords']>>;
}
