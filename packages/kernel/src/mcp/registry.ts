import type {
  AnswerAskUserParams, BackendKind, BoardSeq, CommandParams, CreatedTaskSnapshot,
  DecisionOwner, Seat, SeatId, StaffingRow, TaskId, } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { ExperienceService } from '../experience/service';
import type { AssignmentFlow } from '../orchestrator/assignments/assignment-flow';
import type { TurnCheckpoints } from '../orchestrator/turns/checkpoints';
import { assertLead, isLeadFullAccess, type OrchestratorContext } from '../orchestrator/context';
import type { DecisionGates } from '../orchestrator/gates';
import { isHiringModelDisabled } from '../orchestrator/sessions/hiring-models';
import type { IntegrationChecks } from '../orchestrator/checks/integration-checks';
import type { MailboxScheduler } from '../orchestrator/mailbox/mailbox-scheduler';
import { compactPendingDecisions, compactResolveDecisionResult, compactStaffingSeat } from '../orchestrator/mcp-compact';
import type { ReviewChecks } from '../orchestrator/checks/review-checks';
import type { RosterService } from '../orchestrator/roster/roster-service';
import type { SessionPool } from '../orchestrator/sessions/session-pool';
import { executionByProfile, modelScorecards, scorecardSummary } from '../talent/execution';
import { profileKeyOf } from '../util/model-keys';
import { parseMcpArgs } from './schema-normalize';
import type { McpCallerContext } from './server';
import { ALL_MCP_TOOLS, getToolDefinition, type McpToolAuth } from './tools';

export interface McpDispatchServices {
  readonly store: Store;
  readonly ctx: OrchestratorContext;
  readonly mailbox: MailboxScheduler;
  readonly assignments: AssignmentFlow;
  readonly reviewChecks: ReviewChecks;
  readonly integrationChecks: IntegrationChecks;
  readonly gates: DecisionGates;
  readonly rosterService: RosterService;
  readonly sessions: SessionPool;
  readonly checkpoints: TurnCheckpoints;
  readonly experience: ExperienceService;
  switchModel(taskId: TaskId, args: Record<string, unknown>): Promise<Seat>;
  rollbackTurn(params: CommandParams<'checkpoint/rollback'>): Promise<{ receiptSeq: BoardSeq }>;
  forkTurn(params: CommandParams<'checkpoint/fork'>): Promise<CreatedTaskSnapshot>;
}

type ToolInvocation = {
  services: McpDispatchServices;
  caller: McpCallerContext;
  seat: Seat;
  args: Record<string, unknown>;
};

type McpHandlerFn = (inv: ToolInvocation) => unknown | Promise<unknown>;

function enforceAuth(services: McpDispatchServices, caller: McpCallerContext, seat: Seat, auth: McpToolAuth): void {
  if (auth === 'any') return;
  if (auth === 'lead') {
    assertLead(caller.role);
    assertLead(seat.role);
    return;
  }
  const task = services.store.tasks.getTask(seat.taskId);
  if (
    caller.role !== 'lead'
    || seat.role !== 'lead'
    || task?.leadSeatId !== seat.id
    || seat.permission !== 'full_access'
    || (task.status !== 'active' && task.status !== 'paused')
  ) {
    throw new KernelError('bad_request', '只有开启完全放行的任务主控可以执行此操作');
  }
}

async function resolveDecision(services: McpDispatchServices, seat: Seat, args: Record<string, unknown>): Promise<unknown> {
  const taskId = seat.taskId;
  const gateSeq = args.gateSeq as BoardSeq;
  if (!Number.isSafeInteger(gateSeq) || gateSeq < 1) throw new KernelError('bad_request', '请提供有效的 gateSeq');
  const gate = services.store.board.getEvent(taskId, gateSeq);
  const payload = gate?.payload as (DecisionOwner & { type?: string }) | null;
  if (gate?.kind !== 'gate' || payload?.decisionOwner !== 'lead') throw new KernelError('not_found', '该事项未交给主控裁决');
  const decision = args.decision;
  let raw: unknown;
  switch (payload.type) {
    case 'staffing_proposal':
      if (decision === 'approve' || decision === 'reject') {
        raw = await services.rosterService.decideStaffing({ taskId, proposalSeq: gateSeq, decision }, 'lead');
        break;
      }
      throw new KernelError('bad_request', '此决策不适用于当前事项');
    case 'ask_user':
      if (decision === 'answer') {
        raw = services.gates.answerAskUser({
          taskId,
          gateSeq,
          answer: typeof args.answer === 'string' ? args.answer : '',
          selectedOption: typeof args.selectedOption === 'string' ? args.selectedOption : null,
          ...(Array.isArray(args.answers) ? { answers: args.answers as AnswerAskUserParams['answers'] } : {}),
        }, 'lead');
        break;
      }
      throw new KernelError('bad_request', '此决策不适用于当前事项');
    case 'review_escalation':
      if (decision === 'reopen' || decision === 'waive') {
        const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
        if (!rationale) throw new KernelError('bad_request', '请写明主控裁决理由（rationale）');
        raw = await services.assignments.decideEscalation({ taskId, gateSeq, decision }, rationale);
        break;
      }
      throw new KernelError('bad_request', '此决策不适用于当前事项');
    case 'quota_blocked':
      if (decision === 'wait') {
        raw = services.gates.decideQuotaBlocked({ taskId, gateSeq, decision }, 'lead');
        break;
      }
      throw new KernelError('bad_request', '此决策不适用于当前事项');
    default:
      throw new KernelError('bad_request', '此决策不适用于当前事项');
  }
  return compactResolveDecisionResult(payload.type, gateSeq, String(decision), raw);
}

const MCP_HANDLERS: Readonly<Record<string, McpHandlerFn>> = {
  // ---- Board & messaging ----
  board_post: ({ services, caller, seat, args }) => services.mailbox.boardPost(caller.taskId, seat, args),
  board_read: ({ services, caller, seat, args }) => services.mailbox.boardRead(caller.taskId, seat, args),
  handoff: ({ services, caller, seat, args }) => services.mailbox.handoff(caller.taskId, seat, args),
  ask_user: ({ services, caller, seat, args }) => services.gates.askUser(caller.taskId, seat, args),
  pending_decisions: ({ services, caller }) => compactPendingDecisions(services.gates.pending(caller.taskId, 'lead')),
  resolve_decision: ({ services, seat, args }) => resolveDecision(services, seat, args),
  resume_collaboration: ({ services, caller }) => services.mailbox.resumeCollaboration(caller.taskId),

  // ---- Delivery & review ----
  prepare_delivery_check: ({ services, caller, seat, args }) => services.assignments.prepareDeliveryCheck(caller.taskId, seat, args),
  submit_for_review: ({ services, caller, seat, args }) => services.assignments.submitForReview(caller.taskId, seat, args),
  run_review_check: ({ services, caller, seat, args }) => services.reviewChecks.request(caller.taskId, seat, args),
  review_verdict: ({ services, caller, seat, args }) => services.assignments.reviewVerdict(caller.taskId, seat, args),
  dispute: ({ services, caller, seat, args }) => services.assignments.dispute(caller.taskId, seat, args),
  report_done: ({ services, caller, seat, args }) => services.assignments.reportDone(caller.taskId, seat, args),
  set_task_contract: ({ services, caller, args }) => services.assignments.setTaskContract(caller.taskId, args),
  assign: ({ services, caller, seat, args }) => services.assignments.assign(caller.taskId, seat, args),
  arbitrate_review: ({ services, caller, seat, args }) => services.assignments.arbitrateReview(caller.taskId, seat, args),
  accept_and_merge: ({ services, caller, seat, args }) => services.assignments.acceptAndMerge(caller.taskId, seat, args),
  run_integration_checks: ({ services, caller, args }) => services.integrationChecks.runInWorktree(caller.taskId, args),
  sync_worktree: ({ services, caller, args }) => services.assignments.syncWorktree(caller.taskId, args),

  // ---- Staffing & roster governance ----
  request_staff: ({ services, caller, seat, args }) => services.rosterService.requestStaff(caller.taskId, seat, args),
  propose_staffing: async ({ services, caller, args }) => {
    const { taskId, seatId } = caller;
    const rows = (args.rows ?? []) as StaffingRow[];
    const hiring = services.sessions.getHiringModelSettings();
    const needsModels = Array.isArray(rows) && rows.some((r) =>
      !r?.model?.effort
      || (typeof r?.model?.backend === 'string' && typeof r.model.modelId === 'string'
        && isHiringModelDisabled(hiring, r.model.backend as BackendKind, r.model.modelId.trim())));
    const proposal = services.rosterService.proposeStaffing(
      taskId, seatId, typeof args.rationale === 'string' ? args.rationale : undefined,
      rows, needsModels ? await services.sessions.listModels() : undefined,
    );
    if (isLeadFullAccess(services.store, taskId)) {
      const decided = await services.rosterService.decideStaffing({ taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' }, 'lead');
      return { proposalSeq: proposal.proposalSeq, seats: decided.seats.map(compactStaffingSeat) };
    }
    return { proposalSeq: proposal.proposalSeq, proposedSeats: proposal.proposedSeats.map(compactStaffingSeat) };
  },
  retry_seat: ({ services, caller, args }) => {
    const handle = String(args.seatHandle ?? '').trim().replace(/^@/, '');
    const target = services.store.tasks.getSeat(caller.taskId, handle as SeatId) ?? services.store.tasks.seatByHandle(caller.taskId, handle);
    if (!target || target.role !== 'member') throw new KernelError('not_found', '任务中没有该成员');
    return services.rosterService.retrySeat(caller.taskId, target.id);
  },
  dismiss: ({ services, caller, args }) => services.rosterService.mcpDismiss(caller.taskId, args),
  rename_seat: ({ services, caller, args }) => services.rosterService.mcpRenameSeat(caller.taskId, args),
  revise_roster: async ({ services, caller, args }) => {
    const { taskId, seatId } = caller;
    const hiring = services.sessions.getHiringModelSettings();
    const rawChanges = Array.isArray(args.changes) ? args.changes : [];
    const hasDisabled = rawChanges.some((c) => {
      const m = (c as { patch?: { model?: { backend?: unknown; modelId?: unknown } } } | null)?.patch?.model;
      return typeof m?.backend === 'string' && typeof m.modelId === 'string'
        && isHiringModelDisabled(hiring, m.backend as BackendKind, m.modelId.trim());
    });
    const models = hasDisabled ? await services.sessions.listModels() : undefined;
    return isLeadFullAccess(services.store, taskId)
      ? services.rosterService.applyRosterChangeImmediate(taskId, seatId, args, models)
      : services.rosterService.proposeRosterChange(taskId, seatId, args, models);
  },
  switch_model: ({ services, caller, args }) => services.switchModel(caller.taskId, args),

  // ---- Knowledge (experience and execution scorecards) ----
  experience_search: ({ services, caller, seat, args }) => services.experience.mcpSearch(caller.taskId, seat, args),
  experience_get: ({ services, caller, seat, args }) => services.experience.mcpGet(caller.taskId, seat, args),
  experience_record: ({ services, caller, seat, args }) => services.experience.mcpRecord(caller.taskId, seat, args),
  experience_promote: ({ services, caller, seat, args }) => services.experience.mcpPromote(caller.taskId, seat, args),

  // ---- Ops & checkpoints ----
  seat_context: ({ services, caller, args }) => services.sessions.mcpSeatContext(caller.taskId, args),
  rollback_seat: async ({ services, caller, args }) => {
    const mode = args.mode;
    if (mode !== 'keep_changes' && mode !== 'restore_files') throw new KernelError('bad_request', '请选择成员回退方式');
    const target = services.ctx.resolveTargetSeat(caller.taskId, String(args.seatHandle ?? ''));
    return services.rollbackTurn({ ...await services.checkpoints.memberTarget(caller.taskId, target, args.turnSeq, 'before'), mode, confirmed: true });
  },
  fork_seat: async ({ services, caller, args }) => {
    const phase = args.phase ?? 'after';
    if (phase !== 'before' && phase !== 'after') throw new KernelError('bad_request', '请选择成员回合开始前或结束后的检查点');
    const target = services.ctx.resolveTargetSeat(caller.taskId, String(args.seatHandle ?? ''));
    return services.forkTurn({ ...await services.checkpoints.memberTarget(caller.taskId, target, args.turnSeq, phase), phase });
  },
  check_resources: async ({ services, caller, args }) => {
    const resources = await services.sessions.mcpCheckResources(caller.taskId, args, (id) => services.rosterService.governanceBusyReason(caller.taskId, id));
    if (args.includeScorecards === false) return resources;
    const keys = new Set(resources.backends.flatMap((backend) => backend.models.map((model) => profileKeyOf(backend.backend, model.modelId))));
    const scorecards = executionByProfile(services.store, [...keys], services.ctx.now());
    return { ...resources, backends: resources.backends.map((backend) => ({
      ...backend, models: backend.models.map((model) => ({
        ...model, scorecard: scorecardSummary(scorecards.get(profileKeyOf(backend.backend, model.modelId)) ?? []),
      })),
    })) };
  },
  model_scorecard_get: ({ services, args }) => {
    if (typeof args.backend !== 'string' || typeof args.modelId !== 'string') return modelScorecards(services.store, services.ctx.now()).map(({ backend, modelId, slices }) => ({ backend, modelId, summary: scorecardSummary(slices) }));
    const key = profileKeyOf(args.backend as BackendKind, args.modelId);
    return { profileKey: key, slices: executionByProfile(services.store, [key], services.ctx.now()).get(key) ?? [] };
  },
};

export const REGISTERED_MCP_TOOL_NAMES: readonly string[] = Object.keys(MCP_HANDLERS);

export function missingMcpHandlers(): string[] {
  const missing: string[] = [];
  for (const def of ALL_MCP_TOOLS) if (!MCP_HANDLERS[def.name]) missing.push(def.name);
  return missing;
}

const KNOWLEDGE_CALLS = new Map<string, 'read' | 'write'>([
  ['experience_get', 'read'], ['experience_search', 'read'], ['model_scorecard_get', 'read'],
  ['experience_record', 'write'], ['experience_promote', 'write'],
]);

export async function dispatchRegisteredMcpTool(
  services: McpDispatchServices,
  caller: McpCallerContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<unknown> {
  const def = getToolDefinition(toolName);
  const handler = def ? MCP_HANDLERS[def.name] : undefined;
  if (!def || !handler) throw new KernelError('bad_request', `unknown MCP tool: ${toolName}`);
  const seat = services.store.tasks.getSeat(caller.taskId, caller.seatId);
  if (!seat || seat.lifecycle !== 'active') throw new KernelError('conflict', 'seat is no longer active in this task');
  enforceAuth(services, caller, seat, def.auth);
  const parsed = parseMcpArgs(def.runtimeSchema, rawArgs, toolName, def.schema) as Record<string, unknown>;
  // Count authorized, parsed attempts exactly once at the common entry, including retries and handler errors.
  try {
    services.store.tasks.countMcpCall(caller.taskId, KNOWLEDGE_CALLS.get(def.name));
  } catch {
    // A telemetry write must not interfere with an otherwise valid tool call.
  }
  return handler({ services, caller, seat, args: parsed });
}
