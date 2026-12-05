import { describe, expect, it } from 'vitest';
import type { SeatId } from '@swarmide/shared';
import { computeLocalRoute, describeRoute, extractDraftFromDoc, matchMentionTrigger } from './composerUtils';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';

const asSeatId = (s: string) => s as SeatId;

describe('composerUtils & dual-mode @ routing', () => {
  it('routes a single leading @seat directly to that seat', () => {
    const { text, mentions } = extractDraftFromDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'seat-t1-backend', label: '后端大师' } }, { type: 'text', text: ' 帮我补一条并发单测' }] }],
    });
    expect(text).toBe('@后端大师 帮我补一条并发单测');
    expect(mentions).toEqual([{ seatId: asSeatId('seat-t1-backend'), handle: '后端大师', start: 0, end: 5 }]);
    const route = computeLocalRoute(text, mentions, null);
    expect(route).toEqual({ mode: 'direct', seatId: asSeatId('seat-t1-backend') });
    expect(describeRoute(route, () => '后端大师')).toMatchObject({ kind: 'direct', label: '直达 → @后端大师' });
  });

  it('routes mid-sentence @seat or multiple @seats to lead orchestration', () => {
    const { text, mentions } = extractDraftFromDoc({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: '你看看我们现在动效还有什么可以优化的吧，然后让' },
          { type: 'mention', attrs: { id: 'seat-t1-idea', label: '点子王' } },
          { type: 'text', text: '一起出个方案，后端交给' },
          { type: 'mention', attrs: { id: 'seat-t1-backend', label: '后端大师' } },
          { type: 'text', text: '，最后' },
          { type: 'mention', attrs: { id: 'seat-t1-reviewer', label: '审查官' } },
          { type: 'text', text: '审一下。' },
        ],
      }],
    });
    expect(mentions).toHaveLength(3);
    const route = computeLocalRoute(text, mentions, null);
    expect(route).toEqual({ mode: 'lead', mentions: [asSeatId('seat-t1-idea'), asSeatId('seat-t1-backend'), asSeatId('seat-t1-reviewer')] });
    expect(describeRoute(route, () => '')).toMatchObject({ kind: 'lead_orchestrate', label: '主控编排（涉及 3 个已雇佣职位）' });
    expect(computeLocalRoute('先帮我叫 @后端大师 看一眼接口', [{ seatId: asSeatId('seat-t1-backend'), handle: '后端大师', start: 5, end: 10 }], null))
      .toEqual({ mode: 'lead', mentions: [asSeatId('seat-t1-backend')] });
  });

  it('strictly restricts mentionCandidates to active hired members of the current task', async () => {
    const harness = createKernelTestHarness();
    const seed = await seedStandardWorkspace(harness, { withoutPendingItems: true });
    const kernel = harness.client;

    const multiCands = await kernel.call('composer/mentionCandidates', { taskId: seed.taskUiId });
    expect(multiCands.every((c) => c.taskId === seed.taskUiId)).toBe(true);
    expect(multiCands.map((c) => c.handle)).not.toContain('主理');
    expect(multiCands.map((c) => c.handle)).toContain('后端大师');
    expect(await kernel.call('composer/mentionCandidates', { taskId: seed.taskSoloId })).toEqual([]);

    const crossRes = await kernel.call('composer/send', {
      taskId: seed.taskSoloId, text: '@后端大师 看看这个缓存',
      mentions: [{ seatId: seed.backendId, handle: '后端大师', start: 0, end: 5 }],
      focusSeatId: null, clientMessageId: 'cross-1',
    });
    expect(crossRes.ok).toBe(false);
    if (!crossRes.ok) expect(crossRes.rejections).toEqual([{ seatId: seed.backendId, handle: '后端大师', reason: 'not_in_task' }]);

    await kernel.call('seat/dismiss', { taskId: seed.taskUiId, seatId: seed.ideaId, discardUnmergedWork: false });
    expect((await kernel.call('composer/mentionCandidates', { taskId: seed.taskUiId })).map((c) => c.handle)).not.toContain('点子王');

    const dismissedSend = await kernel.call('composer/send', {
      taskId: seed.taskUiId, text: '@点子王 再给一版',
      mentions: [{ seatId: seed.ideaId, handle: '点子王', start: 0, end: 4 }],
      focusSeatId: null, clientMessageId: 'dismissed-1',
    });
    expect(dismissedSend.ok).toBe(false);
    if (!dismissedSend.ok) expect(dismissedSend.rejections[0]?.reason).toBe('dismissed');
  });

  it('triggers @ mention popup after Chinese characters, ignores emails, and describes default lead route', () => {
    expect(matchMentionTrigger('@')).toEqual({ atIndex: 0, query: '' });
    expect(matchMentionTrigger('然后让@')).toEqual({ atIndex: 3, query: '' });
    expect(matchMentionTrigger('最后@审')).toEqual({ atIndex: 2, query: '审' });
    expect(matchMentionTrigger('后端交给@后端')).toEqual({ atIndex: 4, query: '后端' });
    expect(matchMentionTrigger('contact user@example')).toBeNull();
    expect(describeRoute({ mode: 'lead', mentions: [] }, () => null)).toEqual({ kind: 'lead_default', label: '发给主控' });
  });
});
