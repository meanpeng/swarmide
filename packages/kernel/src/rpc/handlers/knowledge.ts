import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';

type KnowledgeCommands =
  | 'talent/list' | 'fieldRecord/list' | 'fieldRecord/confirm' | 'fieldRecord/decideBatch'
  | 'fieldRecord/revoke' | 'fieldRecord/userCreate'
  | 'talent/profiles' | 'talent/profile' | 'talent/decideProfileProposal'
  | 'talent/rollbackProfileRevision' | 'talent/resolveMirrorConflict'
  | 'experience/list' | 'experience/get' | 'experience/create' | 'experience/update'
  | 'experience/setPinned' | 'experience/setStatus' | 'experience/delete'
  | 'experience/promote' | 'experience/undo' | 'experience/cleanup' | 'experience/export';

export function createKnowledgeHandlers(o: Coordinator): DomainHandlers<KnowledgeCommands> {
  return {
    'talent/list': () => o.rosterService.listTalent(),
    'fieldRecord/list': (p) => o.talent.listFieldRecords(p ?? {}),
    'fieldRecord/confirm': (p) => o.talent.confirmFieldRecord(p.id, p.edits),
    'fieldRecord/decideBatch': (p) => o.talent.decideFieldRecordBatch(p),
    'fieldRecord/revoke': (p) => o.talent.revokeFieldRecords(p ?? {}),
    'fieldRecord/userCreate': (p) => o.talent.userCreateFieldRecord(p),
    'talent/profiles': () => o.talent.listProfiles(),
    'talent/profile': (p) => o.talent.getProfile(p.profileKey),
    'talent/decideProfileProposal': (p) => o.talent.decideProfileProposal(p),
    'talent/rollbackProfileRevision': (p) => o.talent.rollbackProfileRevision(p),
    'talent/resolveMirrorConflict': (p) => o.talent.resolveMirrorConflict(p.strategy),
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
