import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineSessionId } from '@swarmide/shared';
import { CodexAdapter } from '../src/adapters/codex';
import { asRecord } from '../src/util/json';
import { openOpts, replayRig } from './helpers/adapters';
import type { ReplayTransport } from './helpers/replay';

for (const permission of ['auto_edit', 'read_only'] as const)
  test('login replacement preserves idle threads and defers rotation until turns finish: ' + permission, async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'login-test-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const change = () => {
      fs.writeFileSync(path.join(base, 'next'), '{}');
      fs.renameSync(path.join(base, 'next'), path.join(base, 'auth.json'));
    };
    change();
    const servers: ReplayTransport[] = [];
    let count = 0;
    const deps = replayRig([], 'jsonrpc', {
      env: { CODEX_HOME: base },
      spawn: () => {
        const { transport } = replayRig(
          [
            { dir: 'out', msg: { method: 'turn/interrupt', id: 500 } },
            { dir: 'in', msg: { id: 500, result: {} } },
            { dir: 'in', msg: { method: 'turn/completed', params: { threadId: 'thread1', turn: { id: 'turn1', status: 'interrupted' } } } },
          ],
          'jsonrpc',
          {
            pid: 100 + servers.length,
            synthetic: (m) => {
              switch (m.method) {
                case 'thread/start':
                  return { thread: { id: 'thread' + ++count } };
                case 'thread/resume':
                  return { thread: { id: asRecord(m.params).threadId } };
                case 'turn/start':
                  return { turn: { id: 'turn1' } };
                default:
                  return {};
              }
            },
          },
        );
        servers.push(transport);
        return transport;
      },
    }).deps;
    const adapter = new CodexAdapter(deps, { homeDirectory: path.join(base, 'private') });
    t.after(() => adapter.shutdown());
    const first = await adapter.open(openOpts({ permission }));
    const second = permission === 'read_only' ? await adapter.open(openOpts({ permission, sessionId: 'second' as EngineSessionId })) : null;
    await adapter.send(first, { text: 'start' });
    change();
    if (second) await adapter.readQuota();
    assert.equal(servers.length, 1);
    await adapter.interrupt(first);
    await servers[0]!.idle();
    if (second) {
      await adapter.readQuota();
      assert.equal(servers.length, 2);
      await adapter.readQuota();
      assert.equal(servers.length, 2);
    }
    await Promise.all([first, ...(second ? [second] : [])].map((h) => adapter.send(h, { text: 'continue' })));
    assert.equal(servers.length, 2);
    assert.equal(servers[0]!.exited, true);
    assert.deepEqual(
      servers[1]!.written.filter((m) => m.method === 'thread/resume').map((m) => asRecord(m.params).threadId),
      second ? ['thread1', 'thread2'] : ['thread1'],
    );
    assert.equal(servers[1]!.written.filter((m) => m.method === 'thread/start').length, 0);
  });
