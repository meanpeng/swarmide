import { describe, expect, it } from 'vitest';
import type { SeatId } from '@swarmide/shared';
import { computeLocalRoute, describeRoute, extractDraftFromDoc, matchMentionTrigger } from './composerUtils';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';

const sid = (s: string) => s as SeatId;
const mentionNode = (id: string, label: string) => ({ type: 'mention', attrs: { id, label } });
const textNode = (text: string) => ({ type: 'text', text });

describe('composerUtils & dual-mode @ routing', () => {
  it('routes a single leading @seat directly to that seat', () => {
    const { text, mentions } = extractDraftFromDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [mentionNode('seat-t1-backend', '后端大师'), textNode(' 帮我补一条并发单测')] }],
    });
    expect(text).toBe('@后端大师 帮我补一条并发单测');
    expect(mentions).toEqual([{ seatId: sid('seat-t1-backend'), handle: '后端大师', start: 0, end: 5 }]);
    const route = computeLocalRoute(text, mentions, null);
    expect(route).toEqual({ mode: 'direct', seatId: sid('seat-t1-backend') });
    expect(describeRoute(route, () => '后端大师')).toMatchObject({ kind: 'direct', label: '直达 → @后端大师' });
  });

  it('routes mid-sentence @seat or multiple @seats to lead orchestration', () => {
    const { text, mentions } = extractDraftFromDoc({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            textNode('你看看我们现在动效还有什么可以优化的吧，然后让'),
            mentionNode('seat-t1-idea', '点子王'),
            textNode('一起出个方案，后端交给'),
            mentionNode('seat-t1-backend', '后端大师'),
            textNode('，最后'),
            mentionNode('seat-t1-reviewer', '审查官'),
            textNode('审一下。'),
          ],
        },
      ],
    });
    expect(mentions).toHaveLength(3);
    const route = computeLocalRoute(text, mentions, null);
    expect(route).toEqual({ mode: 'lead', mentions: [sid('seat-t1-idea'), sid('seat-t1-backend'), sid('seat-t1-reviewer')] });
    expect(describeRoute(route, () => '')).toMatchObject({ kind: 'lead_orchestrate', label: '主控编排（涉及 3 个已雇佣成员）' });
    expect(
      computeLocalRoute('先帮我叫 @后端大师 看一眼接口', [{ seatId: sid('seat-t1-backend'), handle: '后端大师', start: 5, end: 10 }], null),
    ).toEqual({ mode: 'lead', mentions: [sid('seat-t1-backend')] });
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
      taskId: seed.taskSoloId,
      text: '@后端大师 看看这个缓存',
      mentions: [{ seatId: seed.backendId, handle: '后端大师', start: 0, end: 5 }],
      focusSeatId: null,
      clientMessageId: 'cross-1',
    });
    expect(crossRes.ok).toBe(false);
    if (!crossRes.ok) expect(crossRes.rejections).toEqual([{ seatId: seed.backendId, handle: '后端大师', reason: 'not_in_task' }]);

    await kernel.call('seat/dismiss', { taskId: seed.taskUiId, seatId: seed.ideaId, discardUnmergedWork: false });
    expect((await kernel.call('composer/mentionCandidates', { taskId: seed.taskUiId })).map((c) => c.handle)).not.toContain('点子王');

    const dismissedSend = await kernel.call('composer/send', {
      taskId: seed.taskUiId,
      text: '@点子王 再给一版',
      mentions: [{ seatId: seed.ideaId, handle: '点子王', start: 0, end: 4 }],
      focusSeatId: null,
      clientMessageId: 'dismissed-1',
    });
    expect(dismissedSend.ok).toBe(false);
    if (!dismissedSend.ok) expect(dismissedSend.rejections[0]?.reason).toBe('dismissed');
  });

  it('triggers @ mention popup after Chinese characters, ignores emails, and describes default lead route', () => {
    const cases: [string, { atIndex: number; query: string } | null][] = [
      ['@', { atIndex: 0, query: '' }],
      ['然后让@', { atIndex: 3, query: '' }],
      ['最后@审', { atIndex: 2, query: '审' }],
      ['后端交给@后端', { atIndex: 4, query: '后端' }],
      ['contact user@example', null],
    ];
    for (const [input, expected] of cases) expect(matchMentionTrigger(input)).toEqual(expected);
    expect(describeRoute({ mode: 'lead', mentions: [] }, () => null)).toEqual({ kind: 'lead_default', label: '发给主控' });
  });
});
