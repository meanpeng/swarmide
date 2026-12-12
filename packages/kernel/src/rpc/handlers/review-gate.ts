import type { Coordinator } from '../../orchestrator/coordinator';
import type { DomainHandlers } from './types';

type ReviewGateCommands =
  | 'review/decideEscalation'
  | 'merge/preview'
  | 'merge/check'
  | 'merge/apply'
  | 'merge/resolveReconcile'
  | 'delivery/list'
  | 'delivery/diff'
  | 'gate/decideQuotaBlocked'
  | 'gate/answerAskUser'
  | 'gate/pauseAskUserTimeout'
  | 'gate/cancelAskUser';

export function createReviewGateHandlers(o: Coordinator): DomainHandlers<ReviewGateCommands> {
  return {
    'review/decideEscalation': (p) => o.decideReviewEscalation(p),
    'merge/preview': (p) => o.mergePreview(p.taskId),
    'merge/check': (p) => o.mergeCheck(p.taskId, p.expectedTargetHead, p.expectedCandidateSha),
    'merge/apply': (p) => o.mergeApply(p.taskId, p.expectedTargetHead, p.expectedCandidateSha),
    'merge/resolveReconcile': (p) => {
      o.resolveMergeReconcile(p.taskId, p.intentId, p.note);
      return { status: 'resolved' };
    },
    'delivery/list': (p) => o.deliveries.list(p.taskId, p.summaryOnly),
    'delivery/diff': (p) => o.deliveries.diff(p.taskId, p.assignmentId),
    'gate/decideQuotaBlocked': (p) => o.decideQuotaBlocked(p),
    'gate/answerAskUser': (p) => o.answerAskUser(p),
    'gate/pauseAskUserTimeout': (p) => o.pauseAskUserTimeout(p),
    'gate/cancelAskUser': (p) => o.cancelAskUser(p),
  };
}
