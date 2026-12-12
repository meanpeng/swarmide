import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import type { AbsPath, RpcEvents, TaskId } from '@swarmide/shared';
import { TerminalManager, type PtyProcess } from '../src/terminal/manager';
import { DisposableStore } from '../src/util/disposable';

test('DisposableStore releases resources once in reverse order, including resources added after disposal', () => {
  const store = new DisposableStore();
  const order: string[] = [];
  const first = () => {
    order.push('first');
  };
  const second = {
    dispose() {
      order.push('second');
      store.dispose();
    },
  };
  assert.equal(store.add(first), first);
  store.add(second);
  store.add(first);
  store.dispose();
  store.dispose();
  store.add(() => {
    order.push('late');
  });
  assert.deepEqual(order, ['second', 'first', 'late']);
});

test('DisposableStore aggregates failures after releasing every resource', () => {
  const store = new DisposableStore();
  const first = new Error('first cleanup');
  const last = new Error('last cleanup');
  let released = false;
  store.add(() => {
    throw first;
  });
  store.add(() => {
    released = true;
  });
  store.add(() => {
    throw last;
  });
  assert.throws(
    () => store.dispose(),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [last, first]);
      return true;
    },
  );
  assert.equal(released, true);
  assert.doesNotThrow(() => store.dispose());
});

test('terminal close flushes pending output and releases callbacks even when the PTY emits no exit', async () => {
  let data!: (chunk: string) => void;
  let exit!: (code: number) => void;
  const pty: PtyProcess = {
    write() {},
    resize() {},
    kill() {},
    onData(listener) {
      data = listener;
    },
    onExit(listener) {
      exit = listener;
    },
  };
  const events: Array<RpcEvents['terminal/output' | 'terminal/exit']> = [];
  const manager = new TerminalManager(
    (_event, payload) => events.push(payload),
    () => pty,
  );
  const { id } = manager.open({ cwd: os.tmpdir() as AbsPath, taskId: 'task_terminal' as TaskId, seatId: null });
  data('last output');
  await manager.close(id);
  data('late output');
  exit(0);
  assert.deepEqual(events, [{ terminalId: id, data: 'last output', offset: 0, endOffset: 11 }]);
});
