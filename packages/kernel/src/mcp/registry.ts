import type { DecisionOwner, Seat, TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { ExperienceService } from '../experience/service';
import type { AssignmentFlow } from '../orchestrator/assignments/assignment-flow';
import type { CommandRequestDesk } from '../orchestrator/command-requests';
import { assertLead, type OrchestratorContext } from '../orchestrator/context';
import type { DecisionGates } from '../orchestrator/gates';
import { isHiringModelDisabled } from '../orchestrator/sessions/hiring-models';
import type { MailboxScheduler } from '../orchestrator/mailbox/mailbox-scheduler';
import { compactPendingDecisions, compactResolveDecisionResult, compactStaffingSeat } from '../orchestrator/mcp-compact';
import { STAFFING_GUIDE } from '../orchestrator/prompts';
import type { ReviewChecks } from '../orchestrator/checks/review-checks';
import type { RosterService } from '../orchestrator/roster/roster-service';
import type { SessionPool } from '../orchestrator/sessions/session-pool';
import { executionByProfile, modelScorecards, scorecardSummary } from '../talent/execution';
import { profileKeyOf } from '../util/model-keys';
import { parseMcpArgs } from './schema-normalize';
import type { BoardToolName, KnowledgeToolName, McpArgs, McpToolName, OpsToolName, ReviewToolName, StaffingToolName } from './schemas';
import type { McpCallerContext } from './server';
import { ALL_MCP_TOOLS, getToolDefinition, needsKernelFileListing, type McpToolAuth, type McpToolDefinition } from './tools';
import type { ListFilesResult } from '../util/list-files';

/**
 * What each tool group's handlers may touch. Each group names only the members it calls, so a test fakes just that slice
 * and a new dependency shows up here; the coordinator supplies one object that satisfies them all (`McpDispatchServices`).
 */
interface BoardMcpServices {
  readonly store: { readonly board: Pick<Store['board'], 'getEvent'> };
  readonly mailbox: Pick<MailboxScheduler, 'boardPost' | 'boardRead' | 'handoff'>;
  readonly gates: Pick<DecisionGates, 'askUser' | 'pending' | 'answerAskUser' | 'decideQuotaBlocked'>;
  readonly rosterService: Pick<RosterService, 'decideStaffing'>;
  readonly commandRequests: Pick<CommandRequestDesk, 'request' | 'respond'>;
}

interface ReviewMcpServices {
  readonly assignments: Pick<
    AssignmentFlow,
    | 'submitForReview'
    | 'reviewVerdict'
    | 'dispute'
    | 'reportDone'
    | 'setTaskContract'
    | 'assignFromLead'
    | 'changeUnsubmitted'
    | 'arbitrate'
    | 'acceptAndMerge'
    | 'syncWorktree'
  >;
  readonly reviewChecks: Pick<ReviewChecks, 'request'>;
}

interface StaffingMcpServices {
  readonly sessions: Pick<SessionPool, 'getHiringModelSettings' | 'listModels'>;
  readonly rosterService: Pick<RosterService, 'proposeStaffing' | 'decideStaffing' | 'mcpDismiss'>;
  switchModel(taskId: TaskId, args: McpArgs<'switch_model'>): Promise<Seat>;
}

/** Scorecards are computed from the whole store (`talent/execution`). */
interface ScorecardMcpServices {
  readonly store: Store;
  readonly ctx: Pick<OrchestratorContext, 'now'>;
}

interface KnowledgeMcpServices extends ScorecardMcpServices {
  readonly experience: Pick<ExperienceService, 'mcpSearch' | 'mcpGet' | 'mcpRecord' | 'mcpPromote'>;
}

interface OpsMcpServices extends ScorecardMcpServices {
  readonly sessions: Pick<SessionPool, 'mcpSeatContext' | 'mcpCheckResources'>;
  readonly rosterService: Pick<RosterService, 'governanceBusyReason'>;
  listFiles(seat: Seat, args: McpArgs<'list_files'>): ListFilesResult;
}

/** The common entry resolves the caller's seat and counts the call. */
interface DispatchEntryServices {
  readonly store: { readonly tasks: Pick<Store['tasks'], 'getSeat' | 'countMcpCall'> };
}

export type McpDispatchServices = DispatchEntryServices &
  BoardMcpServices &
  ReviewMcpServices &
  StaffingMcpServices &
  KnowledgeMcpServices &
  OpsMcpServices;

type ToolInvocation<A, S = McpDispatchServices> = {
  services: S;
  caller: McpCallerContext;
  seat: Seat;
  args: A;
};

/** A tool's handler, bound to the parsed output of that tool's runtime schema. */
type McpHandlerFor<N extends McpToolName, S> = (inv: ToolInvocation<McpArgs<N>, S>) => unknown;
/** One handler per tool of a group (named by its schema file), seeing only that group's services. */
type McpHandlerGroup<N extends McpToolName, S> = { readonly [K in N]: McpHandlerFor<K, S> };
/** Exactly one handler per declared tool; a handler whose `args` type does not match its schema does not compile. */
type McpHandlerMap = McpHandlerGroup<McpToolName, McpDispatchServices>;

function enforceAuth(caller: McpCallerContext, seat: Seat, auth: McpToolAuth): void {
  if (auth === 'any') return;
  assertLead(caller.role);
  assertLead(seat.role);
}

async function resolveDecision(services: BoardMcpServices, seat: Seat, args: McpArgs<'resolve_decision'>): Promise<unknown> {
  const taskId = seat.taskId;
  const { gateSeq, decision, answers } = args;
  const gate = services.store.board.getEvent(taskId, gateSeq);
  const payload = gate?.payload as (DecisionOwner & { type?: string }) | null;
  if (gate?.kind !== 'gate' || payload?.decisionOwner !== 'lead') throw new KernelError('not_found', '该事项未交给主控裁决');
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
        if (!answers) throw new KernelError('bad_request', 'answers is required');
        raw = services.gates.answerAskUser({ taskId, gateSeq, answers }, 'lead');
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
  return compactResolveDecisionResult(payload.type, gateSeq, decision, raw);
}

const BOARD_HANDLERS: McpHandlerGroup<BoardToolName, BoardMcpServices> = {
  board_post: ({ services, caller, seat, args }) => services.mailbox.boardPost(caller.taskId, seat, args),
  board_read: ({ services, caller, seat, args }) => services.mailbox.boardRead(caller.taskId, seat, args),
  handoff: ({ services, caller, seat, args }) => services.mailbox.handoff(caller.taskId, seat, args),
  ask_user: ({ services, caller, seat, args }) => services.gates.askUser(caller.taskId, seat, args),
  pending_decisions: ({ services, caller }) => compactPendingDecisions(services.gates.pending(caller.taskId, 'lead')),
  resolve_decision: ({ services, seat, args }) => resolveDecision(services, seat, args),
  request_command: ({ services, caller, seat, args }) => services.commandRequests.request(caller.taskId, seat, args),
  respond_command: ({ services, caller, args }) => services.commandRequests.respond(caller.taskId, caller.seatId, args),
};

const REVIEW_HANDLERS: McpHandlerGroup<ReviewToolName, ReviewMcpServices> = {
  submit_for_review: ({ services, caller, seat, args }) => services.assignments.submitForReview(caller.taskId, seat, args),
  read_review_candidate: ({ services, caller, seat, args }) => services.reviewChecks.request(caller.taskId, seat, args),
  review_verdict: ({ services, caller, seat, args }) => services.assignments.reviewVerdict(caller.taskId, seat, args),
  dispute: ({ services, caller, seat, args }) => services.assignments.dispute(caller.taskId, seat, args),
  report_done: ({ services, caller, seat, args }) => services.assignments.reportDone(caller.taskId, seat, args),
  set_task_contract: ({ services, caller, args }) => services.assignments.setTaskContract(caller.taskId, args),
  assign: ({ services, caller, seat, args }) => services.assignments.assignFromLead(caller.taskId, seat, args),
  cancel_assignment: ({ services, caller, seat, args }) =>
    services.assignments.changeUnsubmitted(caller.taskId, seat, args.assignmentId, { action: 'cancel', reason: args.reason }),
  bind_assignment_checkers: ({ services, caller, seat, args }) =>
    services.assignments.changeUnsubmitted(caller.taskId, seat, args.assignmentId, { action: 'bind', checkers: args.checkers }),
  arbitrate: ({ services, caller, seat, args }) => services.assignments.arbitrate(caller.taskId, seat, args),
  accept_and_merge: ({ services, caller, seat, args }) => services.assignments.acceptAndMerge(caller.taskId, seat, args),
  sync_worktree: ({ services, caller, args }) => services.assignments.syncWorktree(caller.taskId, args),
};

const STAFFING_HANDLERS: McpHandlerGroup<StaffingToolName, StaffingMcpServices> = {
  propose_staffing: async ({ services, caller, args }) => {
    const { taskId, seatId } = caller;
    const { rows } = args;
    const hiring = services.sessions.getHiringModelSettings();
    const needsModels = rows.some((r) => !r.model.effort || isHiringModelDisabled(hiring, r.model.backend, r.model.modelId.trim()));
    const proposal = services.rosterService.proposeStaffing(
      taskId,
      seatId,
      args.rationale,
      rows,
      needsModels ? await services.sessions.listModels() : undefined,
      true,
    );
    if (!proposal.autoApply) return { proposalSeq: proposal.proposalSeq, status: 'awaiting_quota_decision' };
    const decided = await services.rosterService.decideStaffing({ taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' }, 'lead');
    return { proposalSeq: proposal.proposalSeq, seats: decided.seats.map(compactStaffingSeat) };
  },
  dismiss: async ({ services, caller, args }) => {
    const { id, handle, lifecycle, dismissedAt } = await services.rosterService.mcpDismiss(caller.taskId, args);
    return { id, handle, lifecycle, dismissedAt };
  },
  switch_model: ({ services, caller, args }) => services.switchModel(caller.taskId, args),
};

/** Experience and execution scorecards. */
const KNOWLEDGE_HANDLERS: McpHandlerGroup<KnowledgeToolName, KnowledgeMcpServices> = {
  experience_search: ({ services, caller, seat, args }) => services.experience.mcpSearch(caller.taskId, seat, args),
  experience_get: ({ services, caller, seat, args }) => services.experience.mcpGet(caller.taskId, seat, args),
  experience_record: ({ services, caller, seat, args }) => services.experience.mcpRecord(caller.taskId, seat, args),
  experience_promote: ({ services, caller, seat, args }) => services.experience.mcpPromote(caller.taskId, seat, args),
  model_scorecard_get: ({ services, args }) => {
    if (args.backend === undefined || args.modelId === undefined)
      return modelScorecards(services.store, services.ctx.now()).map(({ backend, modelId, slices }) => ({
        backend,
        modelId,
        summary: scorecardSummary(slices),
      }));
    const key = profileKeyOf(args.backend, args.modelId);
    return { profileKey: key, slices: executionByProfile(services.store, [key], services.ctx.now()).get(key) ?? [] };
  },
};

const OPS_HANDLERS: McpHandlerGroup<OpsToolName, OpsMcpServices> = {
  list_files: ({ services, seat, args }) => {
    if (!needsKernelFileListing(seat))
      throw new KernelError('bad_request', 'list_files 仅供无法自行列目录的席位使用，请用你自己的文件工具');
    return services.listFiles(seat, args);
  },
  seat_context: ({ services, caller, args }) => services.sessions.mcpSeatContext(caller.taskId, args),
  check_resources: async ({ services, caller, args }) => {
    const resources = {
      staffingGuide: STAFFING_GUIDE,
      ...(await services.sessions.mcpCheckResources(caller.taskId, args, (id) =>
        services.rosterService.governanceBusyReason(caller.taskId, id),
      )),
    };
    if (args.includeScorecards === false) return resources;
    const keys = new Set(
      resources.backends.flatMap((backend) => backend.models.map((model) => profileKeyOf(backend.backend, model.modelId))),
    );
    const scorecards = executionByProfile(services.store, [...keys], services.ctx.now());
    return {
      ...resources,
      backends: resources.backends.map((backend) => ({
        ...backend,
        models: backend.models.map((model) => {
          const slices = scorecards.get(profileKeyOf(backend.backend, model.modelId));
          return slices?.length ? { ...model, scorecard: scorecardSummary(slices) } : model;
        }),
      })),
    };
  },
};

const MCP_HANDLERS: McpHandlerMap = {
  ...BOARD_HANDLERS,
  ...REVIEW_HANDLERS,
  ...STAFFING_HANDLERS,
  ...KNOWLEDGE_HANDLERS,
  ...OPS_HANDLERS,
};

export const REGISTERED_MCP_TOOL_NAMES: readonly string[] = Object.keys(MCP_HANDLERS);

export function missingMcpHandlers(): string[] {
  const missing: string[] = [];
  for (const def of ALL_MCP_TOOLS) if (!MCP_HANDLERS[def.name]) missing.push(def.name);
  return missing;
}

const KNOWLEDGE_CALLS = new Map<string, 'read' | 'write'>([
  ['experience_get', 'read'],
  ['experience_search', 'read'],
  ['model_scorecard_get', 'read'],
  ['experience_record', 'write'],
  ['experience_promote', 'write'],
]);

export async function dispatchRegisteredMcpTool(
  services: McpDispatchServices,
  caller: McpCallerContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<unknown> {
  const def = getToolDefinition(toolName);
  if (!def) throw new KernelError('bad_request', `unknown MCP tool: ${toolName}`);
  const seat = services.store.tasks.getSeat(caller.taskId, caller.seatId);
  if (!seat || seat.lifecycle !== 'active') throw new KernelError('conflict', 'seat is no longer active in this task');
  enforceAuth(caller, seat, def.auth);
  return dispatchParsedMcpTool(def, { services, caller, seat }, rawArgs);
}

function dispatchParsedMcpTool<N extends McpToolName>(
  def: McpToolDefinition<N>,
  invocation: Omit<ToolInvocation<never>, 'args'>,
  rawArgs: Record<string, unknown>,
): unknown {
  const { services, caller } = invocation;
  const parsed = parseMcpArgs(def.runtimeSchema, rawArgs, def.name, def.schema, def.inputSchema);
  // Count authorized, parsed attempts exactly once at the common entry, including retries and handler errors.
  try {
    services.store.tasks.countMcpCall(caller.taskId, KNOWLEDGE_CALLS.get(def.name));
  } catch {
    // A telemetry write must not interfere with an otherwise valid tool call.
  }
  return MCP_HANDLERS[def.name]({ ...invocation, args: parsed });
}
