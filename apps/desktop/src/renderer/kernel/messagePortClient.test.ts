import { expect, it, vi } from 'vitest';
import type { RpcFrame, TaskId } from '@swarmide/shared';
import { MessagePortKernelClient } from './messagePortClient';

it('drops duplicate and older frames before dispatch and recovers once per gap', () => {
  let deliver!: (frame: RpcFrame) => void;
  const gap = vi.fn(),
    seen: number[] = [];
  const client = new MessagePortKernelClient({
    desktopApi: {
      onKernelFrame(fn) {
        deliver = fn;
        return () => {};
      },
      sendKernelFrame: vi.fn(),
    },
    onEventGap: gap,
  });
  client.on('queue/updated', (_, seq) => seen.push(seq));
  for (const eventSeq of [1, 2, 2, 1, 4, 3, 5])
    deliver({ kind: 'evt', eventSeq, event: 'queue/updated', payload: { taskId: 'task' as TaskId, queue: [] } });
  expect(seen).toEqual([1, 2, 4, 5]);
  expect(gap.mock.calls).toEqual([[3, 4]]);
  client.dispose();
});
