import {
  CONTRACT_VERSION,
  type CommandName, type CommandParams, type CommandResult,
  type RpcEventFrame, type RpcFrame, type RpcRequestFrame, type RpcResponseFrame,
} from '@swarmide/shared';
import { KernelError, toRpcError } from '../errors';
import { listWorkspaceDir, readWorkspaceFilePreview } from '../worktree/filePreview';
import type { Orchestrator } from '../orchestrator/orchestrator';

export const KERNEL_VERSION = '0.1.0';

export interface AttachedConnection {
  handleFrame(frame: unknown): Promise<void>;
  detach(): void;
}

type HandlerMap = {
  [M in CommandName]: (params: CommandParams<M>) => CommandResult<M> | Promise<CommandResult<M>>;
};

export class RpcDispatcher {
  private readonly handlers: HandlerMap;

  constructor(private readonly orch: Orchestrator, private readonly kernelVersion: string = KERNEL_VERSION) {
    const o = this.orch;
    this.handlers = {
      'kernel/hello': async (p) => {
        if (!p || p.contractVersion !== CONTRACT_VERSION) {
          throw new KernelError('contract_mismatch', `contract version mismatch: UI=${String(p?.contractVersion)}, kernel=${CONTRACT_VERSION}`, { expected: CONTRACT_VERSION, got: p?.contractVersion ?? null });
        }
        return { kernelVersion: this.kernelVersion, contractVersion: CONTRACT_VERSION, backends: await o.probeBackends() };
      },
      'task/list': (p) => o.listTasks(p ?? {}),
      'task/create': (p) => o.createTask(p),
      'task/get': (p) => o.getTaskSnapshot(p.taskId),
      'task/rename': (p) => o.renameTask(p.taskId, p.title),
      'task/archive': (p) => o.archiveTask(p.taskId),
      'board/page': (p) => o.boardPage(p.taskId, p.beforeSeq, p.limit),
      'composer/mentionCandidates': (p) => o.mentionCandidates(p.taskId),
      'composer/workspaceMentionCandidates': (p) => o.workspaceMentionCandidates(p.projectDir),
      'composer/previewRoute': (p) => o.previewRoute(p),
      'composer/send': (p) => o.sendMessage(p),
      'queue/list': (p) => o.listQueue(p.taskId),
      'queue/update': (p) => o.updateQueued(p),
      'queue/remove': (p) => o.removeQueued(p.taskId, p.queueId),
      'queue/sendNow': (p) => o.sendQueuedNow(p.taskId, p.queueId, p.strategy),
      'staffing/decide': (p) => o.decideStaffing(p),
      'review/decideEscalation': (p) => o.decideReviewEscalation(p),
      'gate/decideQuotaBlocked': (p) => o.decideQuotaBlocked(p),
      'gate/answerAskUser': (p) => o.answerAskUser(p),
      'gate/pauseAskUserTimeout': (p) => o.pauseAskUserTimeout(p),
      'gate/cancelAskUser': (p) => o.cancelAskUser(p),
      'seat/retry': (p) => o.retrySeat(p.taskId, p.seatId),
      'seat/rename': (p) => o.renameSeat(p.taskId, p.seatId, p.handle),
      'seat/dismiss': (p) => o.dismissSeat(p.taskId, p.seatId, p.discardUnmergedWork, { cascadeWorkspaceRoster: p.cascadeWorkspaceRoster }),
      'seat/clearIdleRoster': (p) => o.clearIdleRoster(p.taskId, p.seatIds),
      'seat/setModel': (p) => o.setSeatModel(p.taskId, p.seatId, p.model),
      'seat/setPermission': (p) => o.setSeatPermission(p.taskId, p.seatId, p.permission, p.confirmFullAccess),
      'session/interrupt': (p) => o.interruptSession(p.taskId, p.seatId),
      'session/compact': (p) => o.compactSession(p.taskId, p.seatId),
      'session/reset': (p) => o.resetSeatSession(p.taskId, p.seatId),
      'approval/respond': (p) => o.respondApproval(p.approvalId, p.decision),
      'approval/respondBatch': (p) => o.respondApprovalBatch(p.approvalIds, p.decision),
      'taskAllowlist/list': (p) => o.listTaskAllowlist(p.taskId),
      'taskAllowlist/revoke': (p) => o.revokeTaskAllow(p.taskId, p.seatId, p.pattern),
      'permissionSettings/get': () => o.getPermissionSettings(),
      'permissionSettings/set': (p) => o.setPermissionSettings(p ?? {}),
      'permissionSettings/testAi': (p) => o.testAiAutoApproval((p ?? {}).apiKey),
      'hiringModels/get': () => o.getHiringModelSettings(),
      'hiringModels/set': (p) => o.setHiringModelSettings(p ?? { disabled: {} }),
      'subscriptionTiers/get': () => o.getSubscriptionTiers(),
      'subscriptionTiers/set': (p) => o.setSubscriptionTiers(p ?? { tiers: {} }),
      'concurrencySettings/get': () => o.getConcurrencySettings(),
      'concurrencySettings/set': (p) => o.setConcurrencySettings(p ?? {}),
      'merge/preview': (p) => o.mergePreview(p.taskId),
      'merge/check': (p) => o.mergeCheck(p.taskId, p.expectedTargetHead, p.expectedCandidateSha),
      'merge/apply': (p) => o.mergeApply(p.taskId, p.expectedTargetHead, p.expectedCandidateSha),
      'delivery/list': (p) => o.listDeliveries(p.taskId),
      'delivery/diff': (p) => o.deliveryDiff(p.taskId, p.assignmentId),
      'workspace/files': (p) => o.listWorkspaceFiles(p.projectDir, p.limit),
      'git/status': (p) => o.getGitStatus(p.projectDir),
      'git/commit': (p) => o.commitWorkspace(p.projectDir, p.message, p.paths),
      'git/revert': (p) => o.revertWorkspaceFile(p.projectDir, p.path),
      'slash/list': (p) => o.listSlashCommands((p ?? {}).projectDir, (p ?? {}).backend),
      'quota/refresh': (p) => o.refreshQuota((p ?? {}).backend),
      'models/list': (p) => o.listModels((p ?? {}).backend),
      'search/query': (p) => o.search(p.query, p.limit),
      'talent/list': () => o.listTalent(),
      'fieldRecord/list': (p) => o.listFieldRecords(p ?? {}),
      'fieldRecord/confirm': (p) => o.confirmFieldRecord(p.id, p.edits),
      'fieldRecord/decideBatch': (p) => o.decideFieldRecordBatch(p),
      'fieldRecord/revoke': (p) => o.revokeFieldRecords(p ?? {}),
      'fieldRecord/userCreate': (p) => o.userCreateFieldRecord(p),
      'talent/profiles': () => o.listTalentProfiles(),
      'talent/profile': (p) => o.getTalentProfile(p.profileKey),
      'talent/decideProfileProposal': (p) => o.decideProfileProposal(p),
      'talent/rollbackProfileRevision': (p) => o.rollbackProfileRevision(p),
      'talent/resolveMirrorConflict': (p) => o.resolveRosterMirrorConflict(p.strategy),
      'experience/list': (p) => o.listExperiences(p),
      'experience/get': (p) => o.getExperience(p.id),
      'experience/create': (p) => o.createExperience(p),
      'experience/update': (p) => o.updateExperience(p.id, p.patch),
      'experience/setPinned': (p) => o.setExperiencePinned(p.id, p.pinned),
      'experience/setStatus': (p) => o.setExperienceStatus(p.id, p.status),
      'experience/delete': (p) => o.deleteExperience(p.id),
      'experience/promote': (p) => o.promoteExperience(p.id),
      'experience/undo': (p) => o.undoExperience(p.taskId, p.seq),
      'experience/cleanup': (p) => o.cleanupExperiences(p),
      'experience/export': (p) => o.exportExperiences(p),
      // ---- 终端与源码管理 ----
      'terminal/open': (p) => o.openTerminal(p),
      'terminal/list': (p) => o.terminals.list((p ?? {}).taskId),
      'terminal/history': (p) => o.terminals.history(p.terminalId),
      'terminal/write': (p) => o.terminals.write(p.terminalId, p.data),
      'terminal/resize': (p) => o.terminals.resize(p.terminalId, p.cols, p.rows),
      'terminal/close': (p) => o.terminals.close(p.terminalId),
      'git/push': (p) => o.gitPush(p.projectDir, p.remote),
      'git/prCreate': (p) => o.gitPrCreate(p.projectDir, p),
      'git/checks': (p) => o.gitChecks(p.projectDir),
      // ---- 体验补全 ----
      'workspace/readFile': (p) => readWorkspaceFilePreview(p.projectDir, p.path),
      'workspace/listDir': (p) => listWorkspaceDir(p.projectDir, p.path),
      // Turn checkpoints
      'checkpoint/get': (p) => o.getTurnCheckpoint(p),
      'checkpoint/rollback': (p) => o.rollbackTurn(p),
      'checkpoint/fork': (p) => o.forkTurn(p),
    };
  }

  async call<M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>> {
    const fn = this.handlers[method];
    if (!fn) throw new KernelError('bad_request', `unknown RPC method: ${String(method)}`);
    return await fn(params);
  }

  attach(send: (frame: RpcFrame) => void): AttachedConnection {
    let eventSeq = 0;
    let detached = false;
    const unsub = this.orch.onEvent((event, payload) => {
      if (detached) return;
      eventSeq++;
      try { send({ kind: 'evt', eventSeq, event, payload } as RpcEventFrame); }
      catch { detach(); }
    });
    const detach = () => { if (!detached) { detached = true; unsub(); } };
    const handleFrame = async (raw: unknown): Promise<void> => {
      if (detached || !raw || typeof raw !== 'object') return;
      const req = raw as Partial<RpcRequestFrame>;
      if (req.kind !== 'req' || typeof req.id !== 'number' || typeof req.method !== 'string') return;
      let res: RpcResponseFrame;
      try {
        const pending = this.call(req.method as CommandName, req.params as never);
        const asOfEventSeq = eventSeq;
        const result = await pending;
        if (req.method === 'task/get' && result && typeof result === 'object') {
          (result as CommandResult<'task/get'>).asOfEventSeq = asOfEventSeq;
        }
        res = { kind: 'res', id: req.id, ok: true, result } as RpcResponseFrame;
      } catch (err) {
        res = { kind: 'res', id: req.id, ok: false, error: toRpcError(err) };
      }
      if (!detached) { try { send(res); } catch { detach(); } }
    };
    return { handleFrame, detach };
  }
}
