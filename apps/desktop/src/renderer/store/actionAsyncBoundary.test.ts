import { describe, expect, it } from 'vitest';
import type { BoardSeq, ExperienceId, SeatId, TaskId } from '@swarmide/shared';
import { SwarmStore } from './SwarmStore';

/**
 * Precondition guards (requireClient / requireActiveTask / requireTaskClient / resolveProjectDir)
 * throw synchronously. Every Promise-returning action must convert that into a rejected promise so
 * `.then(ok, err)` / `.catch()` callers see it; a sync throw would bypass them.
 */
describe('SwarmStore actions keep an async boundary around throwing guards', () => {
  const offline = () => new SwarmStore({ batchMode: 'sync' }).actions;
  const tid = 'task_x' as TaskId;
  const seq = 1 as BoardSeq;

  const cases: [string, (a: SwarmStore['actions']) => Promise<unknown>][] = [
    ['getTalentProfile', (a) => a.getTalentProfile('k')],
    ['listExperiences', (a) => a.listExperiences()],
    ['getExperience', (a) => a.getExperience('e' as ExperienceId)],
    ['createExperience', (a) => a.createExperience({ title: 't', body: 'b' } as never)],
    ['deleteExperience', (a) => a.deleteExperience('e' as ExperienceId)],
    ['cleanupExperiences', (a) => a.cleanupExperiences()],
    ['exportExperiences', (a) => a.exportExperiences()],
    ['resolveTalentMirrorConflict', (a) => a.resolveTalentMirrorConflict('import')],
    ['answerAskUser', (a) => a.answerAskUser(tid, seq, 'yes')],
    ['pauseAskUserTimeout', (a) => a.pauseAskUserTimeout(tid, seq)],
    ['cancelAskUser', (a) => a.cancelAskUser(tid, seq)],
    ['retrySeat', (a) => a.retrySeat(tid, 's' as SeatId)],
    ['renameSeat', (a) => a.renameSeat('s' as SeatId, 'h')],
    ['clearIdleSeats', (a) => a.clearIdleSeats(['s' as SeatId])],
    ['decideReviewEscalation', (a) => a.decideReviewEscalation(tid, seq, 'accept' as never)],
    ['decideRosterChange', (a) => a.decideRosterChange(tid, seq, 'approve')],
    ['waitForQuotaReset', (a) => a.waitForQuotaReset(tid, seq)],
  ];

  it.each(cases)('%s rejects instead of throwing synchronously when disconnected', async (_name, run) => {
    const actions = offline();
    let promise: Promise<unknown> | undefined;
    expect(() => { promise = run(actions); }).not.toThrow();
    await expect(promise).rejects.toThrow();
  });
});
