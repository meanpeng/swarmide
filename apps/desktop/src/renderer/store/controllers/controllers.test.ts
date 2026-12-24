import { describe, expect, it, vi } from 'vitest';
import type { AbsPath, KernelClient, TaskId } from '@swarmide/shared';
import { SwarmStore } from '../SwarmStore';

function fakeClient() {
  const calls: { method: string; params: unknown }[] = [];
  const listeners = new Map<string, Set<(p: unknown, seq: number) => void>>();
  const client = {
    call: vi.fn(async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { method };
    }),
    on: (event: string, fn: (p: unknown, seq: number) => void) => {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return () => {
        set.delete(fn);
      };
    },
  } as unknown as KernelClient;
  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(payload, 1);
  };
  return { client, calls, emit, listenerCount: (e: string) => listeners.get(e)?.size ?? 0 };
}

const dir = '/tmp/ws' as AbsPath;
const tid = 'task_1' as TaskId;

describe('SwarmStore feature controllers', () => {
  it('forward typed params to the matching kernel command (empty-param methods may omit params)', async () => {
    const f = fakeClient();
    const { controllers: ctl } = new SwarmStore({ injectedClient: f.client, batchMode: 'sync' });
    await ctl.settings.getConcurrency();
    await ctl.settings.listModels();
    await ctl.workspace.readFile({ projectDir: dir, path: 'a.ts' });
    await ctl.git.push({ projectDir: dir });
    await ctl.terminal.list({ taskId: tid });
    await ctl.history.boardPage({ taskId: tid, limit: 1 });
    await ctl.scorecards.models();
    await ctl.scorecards.task({ taskId: tid });
    expect(f.calls).toEqual([
      { method: 'concurrencySettings/get', params: {} },
      { method: 'models/list', params: {} },
      { method: 'workspace/readFile', params: { projectDir: dir, path: 'a.ts' } },
      { method: 'git/push', params: { projectDir: dir } },
      { method: 'terminal/list', params: { taskId: tid } },
      { method: 'board/page', params: { taskId: tid, limit: 1 } },
      { method: 'model/scorecards', params: {} },
      { method: 'task/metrics', params: { taskId: tid } },
    ]);
  });

  it('exposes a wrapper for every command the feature views used to call directly', () => {
    const { controllers: ctl } = new SwarmStore({ batchMode: 'sync' });
    const count = Object.values(ctl).reduce((n, group) => n + Object.keys(group).length, 0);
    // 14 settings + 7 environment (incl. 1 event) + 7 workspace + 20 git (incl. 1 event) + 8 terminal (incl. 2 events) + 5 history + 2 scorecards
    // + 8 codexAccounts (incl. 1 event)
    expect(count).toBe(71);
  });

  it('resolves the client at call time, never a client captured at creation', async () => {
    const f = fakeClient();
    const store = new SwarmStore({ batchMode: 'sync' });
    const { search } = store.controllers.workspace;
    await expect(search({ query: 'x' })).rejects.toThrow(/未连接内核/);
    (store as unknown as { ctx: { state: { client: KernelClient | null } } }).ctx.state.client = f.client;
    await expect(search({ query: 'x' })).resolves.toEqual({ method: 'search/query' });
  });

  it('every command rejects (never throws synchronously) while disconnected', async () => {
    const { controllers } = new SwarmStore({ batchMode: 'sync' });
    for (const [group, methods] of Object.entries(controllers)) {
      for (const [name, fn] of Object.entries(methods)) {
        if (name.startsWith('on')) continue;
        let p: Promise<unknown> | undefined;
        expect(() => {
          p = (fn as (x?: unknown) => Promise<unknown>)({});
        }, `${group}.${name}`).not.toThrow();
        await expect(p, `${group}.${name}`).rejects.toThrow();
      }
    }
  });

  it('event subscribers bind to the current client and unsubscribe cleanly; no-op while disconnected', () => {
    const offline = new SwarmStore({ batchMode: 'sync' });
    expect(() => offline.controllers.terminal.onOutput(() => {})()).not.toThrow();

    const f = fakeClient();
    const { controllers: ctl } = new SwarmStore({ injectedClient: f.client, batchMode: 'sync' });
    const seen: unknown[] = [];
    const off = ctl.terminal.onOutput((p) => seen.push(p));
    const offExit = ctl.terminal.onExit((p) => seen.push(p));
    const offMerge = ctl.git.onMergeCheckUpdated((p) => seen.push(p));
    f.emit('terminal/output', { terminalId: 't1', data: 'hi' });
    f.emit('terminal/exit', { terminalId: 't1', exitCode: 0 });
    f.emit('merge/checkUpdated', { taskId: tid });
    expect(seen).toEqual([{ terminalId: 't1', data: 'hi' }, { terminalId: 't1', exitCode: 0 }, { taskId: tid }]);
    off();
    offExit();
    offMerge();
    expect(f.listenerCount('terminal/output') + f.listenerCount('terminal/exit') + f.listenerCount('merge/checkUpdated')).toBe(0);
  });
});
