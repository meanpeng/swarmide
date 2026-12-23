import { CONTRACT_VERSION } from '@swarmide/shared';
import { taskMetrics } from '../../talent/execution';
import { requireTask } from '../../util/lookups';
import { KernelError } from '../../errors';
import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';
import { projectBoardFeed } from '../board-feed';

type TaskBoardCommands =
  | 'kernel/hello'
  | 'task/list'
  | 'task/create'
  | 'attention/batch'
  | 'task/get'
  | 'task/metrics'
  | 'task/rename'
  | 'task/unarchive'
  | 'task/archive'
  | 'checkpoint/get'
  | 'checkpoint/rollback'
  | 'checkpoint/fork'
  | 'board/page'
  | 'turn/steps'
  | 'turn/summaries'
  | 'composer/mentionCandidates'
  | 'composer/workspaceMentionCandidates'
  | 'composer/previewRoute'
  | 'composer/send'
  | 'queue/update'
  | 'queue/remove'
  | 'queue/sendNow'
  | 'search/query';

export function createTaskBoardHandlers(o: Coordinator, kernelVersion: string): DomainHandlers<TaskBoardCommands> {
  return {
    'kernel/hello': async (p) => {
      if (!p || p.contractVersion !== CONTRACT_VERSION) {
        throw new KernelError(
          'contract_mismatch',
          `contract version mismatch: UI=${String(p?.contractVersion)}, kernel=${CONTRACT_VERSION}`,
          { expected: CONTRACT_VERSION, got: p?.contractVersion ?? null },
        );
      }
      return { kernelVersion, contractVersion: CONTRACT_VERSION, backends: await o.sessions.probeBackends() };
    },
    'task/list': (p) => o.listTasks(p ?? {}),
    'task/create': (p, eventSeq) => o.createTask(p, undefined, eventSeq),
    'attention/batch': (p, eventSeq) => ({ tasks: o.projections.background(p.taskIds), asOfEventSeq: eventSeq?.() ?? 0 }),
    'task/get': (p, eventSeq) => ({ ...o.getTaskSnapshot(p.taskId), asOfEventSeq: eventSeq?.() ?? 0 }),
    'task/metrics': (p) => taskMetrics(o.store, requireTask(o.store, p.taskId).id),
    'task/rename': (p) => o.renameTask(p.taskId, p.title),
    'task/unarchive': (p) => o.unarchiveTask(p.taskId),
    'task/archive': (p) => o.archiveTask(p.taskId),
    'checkpoint/get': (p) => o.getTurnCheckpoint(p),
    'checkpoint/rollback': (p) => o.rollbackTurn(p),
    'checkpoint/fork': (p, eventSeq) => o.forkTurn(p, eventSeq),
    'board/page': (p) => projectBoardFeed(o.store, p.taskId, o.boardPage(p.taskId, p.beforeSeq, p.limit)),
    'turn/steps': (p) => o.turnSteps(p.taskId, p.kernelTurnId),
    'turn/summaries': (p) => o.turnSummaries(p),
    'composer/mentionCandidates': (p) => o.rosterService.mentionCandidates(p.taskId),
    'composer/workspaceMentionCandidates': (p) => o.rosterService.workspaceMentionCandidates(p.projectDir),
    'composer/previewRoute': (p) => o.mailbox.previewRoute(p),
    'composer/send': (p) => o.sendMessage(p),
    'queue/update': (p) => o.updateQueued(p),
    'queue/remove': (p) => o.removeQueued(p.taskId, p.queueId),
    'queue/sendNow': (p) => o.sendQueuedNow(p.taskId, p.queueId, p.strategy),
    'search/query': (p) => o.store.board.search(p.query, Math.min(Math.max(p.limit ?? 50, 1), 200)),
  };
}
