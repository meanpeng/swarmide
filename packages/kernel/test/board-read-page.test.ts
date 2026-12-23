import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq } from '@swarmide/shared';
import { ANTIGRAVITY_RESULT_BYTES } from '../src/orchestrator/board-read-page';
import { hireSeats, newTask, useEnv } from './helpers/flow';

type Page = { events: { seq: number; body: string }[]; nextSince?: number; note?: string };

test('long board reads reach Antigravity seats in pages that lose nothing; other seats get them whole', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [reviewer] = await hireSeats(env.orch, taskId, leadId, [{ handle: '审查', access: 'read', backend: 'antigravity', modelId: 'm' }]);
  const post = (body: string): BoardSeq =>
    env.store.board.appendEvent({
      taskId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: leadId },
      body,
      payload: null,
      createdAt: 1,
    }).seq;
  const long = '结论：😀 "引号"\n'.repeat(1200);
  const seqs = [post(long), post('短消息'), post('x'.repeat(7000)), post('尾')];
  const read = async (seatId: string, args: Record<string, unknown>) => {
    const page = (await env.orch.handleMcpTool(
      { taskId, seatId: seatId as never, role: seatId === leadId ? 'lead' : 'member' },
      'board_read',
      args,
    )) as Page;
    if (seatId !== leadId) assert.ok(Buffer.byteLength(JSON.stringify(page)) <= ANTIGRAVITY_RESULT_BYTES);
    return page;
  };

  assert.equal((await read(leadId, { seqs: [seqs[0]] })).events[0]!.body, long);

  let text = '';
  for (let offset = 0, pages = 0; ; pages++) {
    assert.ok(pages < 20, 'paging must advance');
    const page = await read(reviewer!.id, { seqs: [seqs[0]], offset });
    text += page.events[0]!.body;
    const next = /offset=(\d+)/.exec(page.note ?? '');
    if (!next) break;
    offset = Number(next[1]);
  }
  assert.equal(text, long);

  const batch = await read(reviewer!.id, { seqs: seqs.slice(1) });
  const rest = /seqs=\[([\d,]+)\]\)/.exec(batch.note ?? '');
  assert.deepEqual([...batch.events.map((e) => e.seq), ...(rest ? rest[1]!.split(',').map(Number) : [])], seqs.slice(1));

  const seen: number[] = [];
  for (let since: number | undefined = seqs[0]! - 1, n = 0; since !== undefined && n < 10; n++) {
    const page: Page = await read(reviewer!.id, { since });
    seen.push(...page.events.map((e) => e.seq));
    since = page.events.length ? page.nextSince : undefined;
  }
  assert.deepEqual(seen, seqs);
});
