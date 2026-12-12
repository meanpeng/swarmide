import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardRecord } from '@swarmide/shared';
import { Store } from '../src/db/store';
import { notifyLeadSystem } from '../src/orchestrator/context-helpers';
import type { OrchestratorContext } from '../src/orchestrator/ports';
import { newTask, useEnv } from './helpers/flow';

function memoryStore(t: test.TestContext): Store {
  const store = new Store(':memory:');
  t.after(() => store.close());
  return store;
}

test('afterCommit runs once after the outermost commit, in registration order, from any depth', (t) => {
  const store = memoryStore(t);
  const log: string[] = [];
  store.tx(() => {
    store.afterCommit(() => log.push('outer-1'));
    store.tx(() => {
      store.afterCommit(() => log.push('inner'));
      store.tx(() => store.afterCommit(() => log.push('innermost')));
    });
    assert.equal(log.length, 0, 'released savepoints do not run callbacks');
    store.afterCommit(() => log.push('outer-2'));
  });
  assert.deepEqual(log, ['outer-1', 'inner', 'innermost', 'outer-2']);
  assert.equal(store.inTransaction, false);
});

test('afterCommit drops callbacks of a rolled-back savepoint and of a rolled-back outer transaction', (t) => {
  const store = memoryStore(t);
  const log: string[] = [];
  store.tx(() => {
    store.afterCommit(() => log.push('kept'));
    assert.throws(() =>
      store.tx(() => {
        store.afterCommit(() => log.push('savepoint'));
        store.tx(() => store.afterCommit(() => log.push('released-into-savepoint')));
        throw new Error('inner');
      }),
    );
  });
  assert.deepEqual(log, ['kept']);
  assert.throws(() =>
    store.tx(() => {
      store.tx(() => store.afterCommit(() => log.push('nested')));
      store.afterCommit(() => log.push('outer'));
      throw new Error('outer');
    }),
  );
  assert.deepEqual(log, ['kept'], 'nothing runs when the outermost transaction rolls back');
  store.tx(() => store.afterCommit(() => log.push('next')));
  assert.deepEqual(log, ['kept', 'next'], 'a rollback leaves no stale callbacks behind');
});

test('afterCommit outside a transaction runs immediately; a throwing callback is logged and the rest still run', (t) => {
  const store = memoryStore(t);
  const log: string[] = [];
  store.afterCommit(() => log.push('now'));
  assert.deepEqual(log, ['now']);
  const logged: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logged.push(args));
  const out = store.tx(() => {
    store.afterCommit(() => {
      throw new Error('listener broke');
    });
    store.afterCommit(() => log.push('after-throw'));
    return 42;
  });
  assert.equal(out, 42, 'the transaction result is unaffected');
  assert.deepEqual(log, ['now', 'after-throw']);
  assert.equal(logged.length, 1);
  assert.match(String((logged[0]![1] as Error).message), /listener broke/);
  store.tx(() => {
    store.tx(() => store.afterCommit(() => log.push('reentrant')));
    store.afterCommit(() => store.tx(() => store.afterCommit(() => log.push('registered-while-flushing'))));
  });
  assert.deepEqual(log.slice(2), ['reentrant', 'registered-while-flushing']);
});

test('kernel events emitted inside a caller transaction are pushed only after it commits, and never on rollback', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  const ctx = (env.orch as unknown as { ctx: OrchestratorContext }).ctx;
  const payload = () => ({ type: 'quota_retry_failed', gateSeq: 1, seatId: leadId, error: 'x' });
  const appended = () =>
    env.emitted.filter((e) => e.event === 'board/appended').map((e) => (e.payload as { event: BoardRecord }).event.body);

  const before = env.emitted.length;
  env.store.tx(() => {
    notifyLeadSystem(ctx, taskId, leadId, '提交后才推送', { payload: payload() });
    ctx.emit('task/updated', { task: env.store.tasks.getTask(taskId)! });
    assert.equal(env.emitted.length, before, 'nothing reaches listeners while the outer transaction is open');
  });
  assert.ok(appended().includes('提交后才推送'));
  assert.deepEqual(
    env.emitted.slice(before).map((e) => e.event),
    ['board/appended', 'task/updated'],
    'deferred pushes keep their order',
  );

  const mid = env.emitted.length;
  assert.throws(() =>
    env.store.tx(() => {
      notifyLeadSystem(ctx, taskId, leadId, '回滚后不推送', { payload: payload() });
      throw new Error('abort');
    }),
  );
  assert.equal(env.emitted.length, mid, 'a rolled-back transaction pushes nothing');
  assert.equal(
    env.store.board.page(taskId, undefined, 200).some((e) => e.body === '回滚后不推送'),
    false,
  );
});
