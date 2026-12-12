import { useLayoutEffect } from 'react';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type { AbsPath, BoardSeq, ExperienceEntry, KernelClient, ModelRef } from '@swarmide/shared';
import { createKernelTestHarness, createTempDir, withRpcOverrides, wrapKernelClient } from '../test/kernelTestHarness';
import {
  SwarmProvider,
  SwarmStore,
  isSameWorkspacePath,
  matchesActiveWorkspace,
  normalizeWorkspacePath,
  useExperienceSlice,
  useSwarm,
  type ExperienceSlice,
  type SwarmContextValue,
} from './SwarmContext';
import { parseExperienceRecordedEvent } from '../components/timeline/mainline';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null };

async function mountExp(client: KernelClient, frames?: { dir: string | null; titles: string[] }[]) {
  let ctx!: SwarmContextValue, slice!: ExperienceSlice;
  function Probe() {
    ctx = useSwarm();
    slice = useExperienceSlice();
    useLayoutEffect(() => {
      frames?.push({ dir: slice.activeProjectDir, titles: slice.experienceEntries.map((e) => e.title) });
    });
    return null;
  }
  const view = render(
    <SwarmProvider injectedClient={client}>
      <Probe />
    </SwarmProvider>,
  );
  await waitFor(() => expect(ctx.loading).toBe(false));
  return {
    get ctx() {
      return ctx;
    },
    get slice() {
      return slice;
    },
    unmount: view.unmount,
  };
}

describe('workspace path normalization helpers', () => {
  it('normalizes trailing directory separators while preserving legal POSIX filename chars and root paths', () => {
    const cases: [string | null, string | null][] = [
      [null, null],
      ['   ', null],
      ['/', '/'],
      ['///', '/'],
      ['C:\\\\', 'C:\\'],
      ['C:/', 'C:/'],
      ['/tmp/repo///', '/tmp/repo'],
      ['/tmp/repo ', '/tmp/repo '],
      ['/tmp/repo\\', '/tmp/repo\\'],
      ['C:\\work\\repo\\', 'C:\\work\\repo'],
    ];
    for (const [input, expected] of cases) expect(normalizeWorkspacePath(input)).toBe(expected);
    expect(isSameWorkspacePath('/tmp/repo', '/tmp/repo/')).toBe(true);
    expect(isSameWorkspacePath('/tmp/repo', '/tmp/repo ')).toBe(false);
    expect(matchesActiveWorkspace('/private/var/repo', '/var/repo', '/private/var/repo')).toBe(true);
  });
});

describe('SwarmStore experience slice & isolation', () => {
  it('loads workspace experiences on bootstrap, switches workspaces without frame-1 leak, and clears in solo chat', async () => {
    const h = createKernelTestHarness();
    const dirA = createTempDir('swarm-exp-a-'),
      dirB = createTempDir('swarm-exp-b-');
    const taskA = await h.client.call('task/create', { title: 'Task A', projectDir: dirA, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'Task B', projectDir: dirB, lead: LEAD_MODEL, permission: 'auto_edit' });
    const soloTask = await h.client.call('task/create', { title: 'Solo', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit' });
    await h.client.call('experience/create', {
      projectDir: dirA,
      scope: 'shared',
      category: 'convention',
      title: 'A规约',
      detail: 'A细节',
    });
    await h.client.call('experience/create', { projectDir: dirB, scope: 'shared', category: 'pitfall', title: 'B坑点', detail: 'B细节' });

    const frames: { dir: string | null; titles: string[] }[] = [];
    const view = await mountExp(h.client, frames);
    try {
      await act(async () => {
        await view.ctx.selectTask(taskA.task.id);
      });
      await waitFor(() => expect(view.ctx.experienceEntries.map((e) => e.title)).toEqual(['A规约']));

      frames.length = 0;
      await act(async () => {
        await view.ctx.selectTask(taskB.task.id);
      });
      await waitFor(() => expect(view.ctx.experienceEntries.map((e) => e.title)).toEqual(['B坑点']));
      expect(frames.some((f) => f.dir === dirB && f.titles.includes('A规约'))).toBe(false);

      frames.length = 0;
      await act(async () => {
        await view.ctx.selectTask(soloTask.task.id);
      });
      await waitFor(() => expect(view.ctx.activeProjectDir).toBeNull());
      expect(view.ctx.experienceEntries).toEqual([]);
      expect(frames.some((f) => f.dir === null && f.titles.length > 0)).toBe(false);
    } finally {
      view.unmount();
      await h.dispose();
    }
  });

  it('auto-refreshes on experience/updated for active workspace, ignores others, and discards stale list responses', async () => {
    const h = createKernelTestHarness();
    const dirA = createTempDir('swarm-exp-live-a-'),
      dirB = createTempDir('swarm-exp-live-b-');
    const taskA = await h.client.call('task/create', { title: 'A', projectDir: dirA, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'B', projectDir: dirB, lead: LEAD_MODEL, permission: 'auto_edit' });

    let releaseSlowA: (() => void) | null = null,
      delayNextA = false;
    const wrapped = wrapKernelClient(
      withRpcOverrides(h.client, {
        'experience/list': async (result, params) => {
          if (delayNextA && params.projectDir === dirA) {
            delayNextA = false;
            await new Promise<void>((r) => {
              releaseSlowA = r;
            });
          }
          return result;
        },
      }),
    );

    const view = await mountExp(wrapped.client);
    try {
      await act(async () => {
        await view.ctx.selectTask(taskA.task.id);
      });
      await waitFor(() => expect(view.ctx.activeProjectDir).toBe(dirA));

      await h.client.call('experience/create', {
        projectDir: dirA,
        scope: 'shared',
        category: 'playbook',
        title: '实时经验',
        detail: '内容',
      });
      await waitFor(() => expect(view.ctx.experienceEntries.some((e) => e.title === '实时经验')).toBe(true));

      const countBefore = view.ctx.experienceEntries.length;
      wrapped.emit('experience/updated', {
        projectDir: dirB,
        reason: 'created',
        entryId: 'exp_other' as ExperienceEntry['id'],
        scope: 'shared',
        seatHandle: null,
      });
      expect(view.ctx.experienceEntries.length).toBe(countBefore);

      delayNextA = true;
      const slowRefresh = view.ctx.refreshExperiences();
      await waitFor(() => expect(releaseSlowA).not.toBeNull());
      await act(async () => {
        await view.ctx.selectTask(taskB.task.id);
      });
      await waitFor(() => expect(view.ctx.activeProjectDir).toBe(dirB));
      releaseSlowA!();
      await slowRefresh;
      expect(view.ctx.experienceEntries.some((e) => e.title === '实时经验')).toBe(false);
    } finally {
      view.unmount();
      await h.dispose();
    }
  });

  it('exposes full CRUD, standalone listExperiences, cleanup, export, canonical refresh, and undoExperience', async () => {
    const h = createKernelTestHarness();
    const dir = createTempDir('swarm-exp-crud-');
    const task = await h.client.call('task/create', { title: 'CRUD', projectDir: dir, lead: LEAD_MODEL, permission: 'auto_edit' });

    const view = await mountExp(h.client);
    try {
      await act(async () => {
        await view.ctx.selectTask(task.task.id);
      });
      await waitFor(() => expect(view.ctx.activeProjectDir).toBe(dir));

      const created = await act(async () =>
        view.ctx.createExperience({ scope: 'seat', seatHandle: '前端', category: 'convention', title: '初始经验', detail: '初始细节' }),
      );
      await waitFor(() => expect(view.ctx.experienceEntries.some((e) => e.id === created.id)).toBe(true));
      expect((await view.ctx.getExperience(created.id)).title).toBe('初始经验');

      const mutations: [() => Promise<unknown>, (e: ExperienceEntry) => unknown, unknown][] = [
        [() => view.ctx.updateExperience(created.id, { title: '修订经验' }), (e) => e.title, '修订经验'],
        [() => view.ctx.setExperiencePinned(created.id, true), (e) => e.pinned, true],
        [() => view.ctx.promoteExperience(created.id), (e) => e.scope, 'shared'],
        [() => view.ctx.setExperienceStatus(created.id, 'expired'), (e) => e.status, 'expired'],
      ];
      for (const [mutate, pick, expected] of mutations) {
        await act(async () => {
          await mutate();
        });
        await waitFor(() => expect(pick(view.ctx.experienceEntries.find((e) => e.id === created.id)!)).toBe(expected));
      }

      expect((await view.ctx.listExperiences({ scope: 'shared' })).entries.some((e) => e.id === created.id)).toBe(true);
      expect((await view.ctx.cleanupExperiences({ dryRun: true })).dryRun).toBe(true);
      const exported = await view.ctx.exportExperiences();
      expect(exported.files.length).toBeGreaterThanOrEqual(0);
      expect(exported.exportDir).toBeTruthy();

      const realDir = fs.realpathSync(dir) as AbsPath;
      expect((await act(async () => view.ctx.refreshExperiences({ projectDir: realDir })))?.projectDir).toBe(realDir);

      await act(async () => {
        await view.ctx.deleteExperience(created.id);
      });
      await waitFor(() => expect(view.ctx.experienceEntries.some((e) => e.id === created.id)).toBe(false));

      const leadSeat = task.seats.find((s) => s.role === 'lead')!;
      await act(async () => {
        await h.orch.handleMcpTool({ taskId: task.task.id, seatId: leadSeat.id, role: 'lead' }, 'experience_record', {
          action: 'create',
          scope: 'seat',
          category: 'playbook',
          title: '可撤销',
          detail: '测试',
        });
      });
      let expSeq!: BoardSeq;
      await waitFor(() => {
        const ev = view.ctx.boardEvents.find((e) => parseExperienceRecordedEvent(e)?.title === '可撤销');
        expect(ev).toBeDefined();
        expSeq = ev!.seq;
      });
      expect((await act(async () => view.ctx.undoExperience(task.task.id, expSeq))).undone).toBe(true);
    } finally {
      view.unmount();
      await h.dispose();
    }
  });

  it('triggers fallback refresh on mutation when experience/updated event is missing', async () => {
    const h = createKernelTestHarness();
    const dir = createTempDir('swarm-exp-fallback-');
    await h.client.call('task/create', { title: 'FB', projectDir: dir, lead: LEAD_MODEL, permission: 'auto_edit' });
    const entry = await h.client.call('experience/create', {
      projectDir: dir,
      scope: 'shared',
      category: 'convention',
      title: '原标题',
      detail: '原内容',
    });

    let listCalls = 0;
    const baseClient = withRpcOverrides(h.client, { 'experience/list': (res) => (listCalls++, res) });
    const silentClient: KernelClient = {
      call: baseClient.call.bind(baseClient),
      on: ((event: string, listener: (...args: unknown[]) => void) =>
        event === 'experience/updated' ? () => {} : baseClient.on(event as never, listener as never)) as typeof baseClient.on,
    };

    const view = await mountExp(silentClient);
    try {
      await waitFor(() => expect(view.slice.experienceEntries.some((e) => e.id === entry.id)).toBe(true));
      const beforeCalls = listCalls;
      await act(async () => {
        await view.ctx.updateExperience(entry.id, { title: '兜底刷新标题' });
      });
      await waitFor(() => expect(view.slice.experienceEntries.find((e) => e.id === entry.id)?.title).toBe('兜底刷新标题'));
      expect(listCalls).toBeGreaterThan(beforeCalls);
    } finally {
      view.unmount();
      await h.dispose();
    }
  });

  it('rejects asynchronously instead of throwing synchronously when client or workspace is missing', async () => {
    const offline = new SwarmStore();
    try {
      const p1 = offline.actions.getExperience('exp_1' as ExperienceEntry['id']);
      await expect(p1).rejects.toThrow('当前未连接内核');
    } finally {
      offline.dispose();
    }

    const h = createKernelTestHarness();
    const noWs = new SwarmStore({ injectedClient: h.client });
    noWs.start();
    try {
      await waitFor(() => expect(noWs.getState().loading).toBe(false));
      expect(noWs.getState().activeProjectDir).toBeNull();
      const p3 = noWs.actions.listExperiences();
      const p4 = noWs.actions.exportExperiences();
      await expect(p3).rejects.toThrow('当前无活动工作区');
      await expect(p4).rejects.toThrow('当前无活动工作区');
    } finally {
      noWs.dispose();
      await h.dispose();
    }
  });
});
