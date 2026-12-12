import type { Coordinator } from '../../orchestrator/coordinator';
import { modelScorecards } from '../../talent/execution';
import type { DomainHandlers } from './types';

type KnowledgeCommands =
  | 'model/scorecards'
  | 'experience/list'
  | 'experience/get'
  | 'experience/create'
  | 'experience/update'
  | 'experience/setPinned'
  | 'experience/setStatus'
  | 'experience/delete'
  | 'experience/promote'
  | 'experience/undo'
  | 'experience/cleanup'
  | 'experience/export';

export function createKnowledgeHandlers(o: Coordinator): DomainHandlers<KnowledgeCommands> {
  return {
    'model/scorecards': () => modelScorecards(o.store, Date.now()),
    'experience/list': (p) => o.experience.list(p),
    'experience/get': (p) => o.experience.get(p.id),
    'experience/create': (p) => o.experience.create(p),
    'experience/update': (p) => o.experience.update(p.id, p.patch),
    'experience/setPinned': (p) => o.experience.setPinned(p.id, p.pinned),
    'experience/setStatus': (p) => o.experience.setStatus(p.id, p.status),
    'experience/delete': (p) => o.experience.delete(p.id),
    'experience/promote': (p) => o.experience.promote(p.id),
    'experience/undo': (p) => o.experience.undoBoardEvent(p.taskId, p.seq),
    'experience/cleanup': (p) => o.experience.cleanup(p),
    'experience/export': (p) => o.experience.exportToWorkspace(p),
  };
}
