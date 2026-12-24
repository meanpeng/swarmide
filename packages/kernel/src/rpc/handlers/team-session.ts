import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';

type TeamSessionCommands =
  | 'staffing/decide'
  | 'seat/retry'
  | 'seat/rename'
  | 'seat/dismiss'
  | 'seat/clearIdleRoster'
  | 'seat/setModel'
  | 'seat/setPermission'
  | 'session/interrupt'
  | 'session/compact'
  | 'session/reset'
  | 'approval/respond'
  | 'approval/respondBatch'
  | 'taskAllowlist/list'
  | 'taskAllowlist/revoke'
  | 'permissionSettings/get'
  | 'permissionSettings/set'
  | 'permissionSettings/testAi'
  | 'hiringModels/get'
  | 'hiringModels/set'
  | 'subscriptionTiers/get'
  | 'subscriptionTiers/set'
  | 'concurrencySettings/get'
  | 'concurrencySettings/set'
  | 'recoverySettings/get'
  | 'recoverySettings/set'
  | 'slash/list'
  | 'quota/refresh'
  | 'models/list';

export function createTeamSessionHandlers(o: Coordinator): DomainHandlers<TeamSessionCommands> {
  return {
    'staffing/decide': (p) => o.decideStaffing(p),
    'seat/retry': (p) => o.retrySeat(p.taskId, p.seatId),
    'seat/rename': (p) => o.renameSeat(p.taskId, p.seatId, p.handle),
    'seat/dismiss': (p) => o.dismissSeat(p.taskId, p.seatId, p.discardUnmergedWork, { cascadeWorkspaceRoster: p.cascadeWorkspaceRoster }),
    'seat/clearIdleRoster': (p) => o.trackTaskMutation(p.taskId, () => o.rosterService.clearIdleRoster(p.taskId, p.seatIds)),
    'seat/setModel': (p) => o.setSeatModel(p.taskId, p.seatId, p.model),
    'seat/setPermission': (p) => o.setSeatPermission(p.taskId, p.seatId, p.permission, p.confirmFullAccess),
    'session/interrupt': (p) => o.sessions.interruptSession(p.taskId, p.seatId),
    'session/compact': (p) => o.compactSession(p.taskId, p.seatId),
    'session/reset': (p) => o.resetSeatSession(p.taskId, p.seatId),
    'approval/respond': (p) => o.approvals.respond(p.approvalId, p.decision),
    'approval/respondBatch': async (p) => ({ results: await o.approvals.respondBatch(p.approvalIds, p.decision) }),
    'taskAllowlist/list': (p) => o.listTaskAllowlist(p.taskId),
    'taskAllowlist/revoke': (p) => o.approvals.revokeTaskAllow(p.taskId, p.seatId, p.pattern),
    'permissionSettings/get': () => o.sessions.getPermissionSettings(),
    'permissionSettings/set': (p) => o.setPermissionSettings(p ?? {}),
    'permissionSettings/testAi': (p) => o.sessions.testAiAutoApproval((p ?? {}).apiKey),
    'hiringModels/get': () => o.sessions.getHiringModelSettings(),
    'hiringModels/set': (p) => o.sessions.setHiringModelSettings(p ?? { disabled: {} }),
    'subscriptionTiers/get': () => o.sessions.getSubscriptionTiers(),
    'subscriptionTiers/set': (p) => o.sessions.setSubscriptionTiers(p ?? { tiers: {} }),
    'concurrencySettings/get': () => o.mailbox.getConcurrencySettings(),
    'concurrencySettings/set': (p) => o.mailbox.setConcurrencySettings(p ?? {}),
    'recoverySettings/get': () => o.sessions.getRecoverySettings(),
    'recoverySettings/set': (p) => o.sessions.setRecoverySettings(p ?? {}),
    'slash/list': (p) => o.sessions.listSlashCommands((p ?? {}).projectDir, (p ?? {}).backend),
    'quota/refresh': (p) => o.sessions.refreshQuota((p ?? {}).backend),
    'models/list': (p) => o.sessions.listModels((p ?? {}).backend),
  };
}
