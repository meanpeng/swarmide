import React, { useLayoutEffect } from 'react';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type {
  AbsPath,
  BoardSeq,
  ExperienceEntry,
  ExperienceListResult,
  ModelRef,
} from '@swarmide/shared';
import { createKernelTestHarness, withRpcOverrides, wrapKernelClient } from '../test/kernelTestHarness';
import {
  SwarmProvider,
  isSameWorkspacePath,
  matchesActiveWorkspace,
  normalizeWorkspacePath,
  useExperienceSlice,
  useSwarm,
  useSwarmActions,
  type ExperienceSlice,
  type SwarmContextValue,
} from './SwarmContext';
import { parseExperienceRecordedEvent } from '../components/timeline/mainline';

const LEAD_MODEL: ModelRef = { backend: 'claude-code', modelId: 'claude-sonnet-4-6', effort: null };
const tempDirs: string[] = [];

function makeTempWorkspace(prefix: string): AbsPath {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir as AbsPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('workspace path normalization helpers', () => {
  it('normalizes trailing directory separators while preserving legal POSIX filename chars and root paths', () => {
    expect(normalizeWorkspacePath(null)).toBeNull();
    expect(normalizeWorkspacePath('   ')).toBeNull();
    expect(normalizeWorkspacePath('/')).toBe('/');
    expect(normalizeWorkspacePath('///')).toBe('/');
    expect(normalizeWorkspacePath('C:\\\\')).toBe('C:\\');
    expect(normalizeWorkspacePath('C:/')).toBe('C:/');
    expect(normalizeWorkspacePath('/tmp/repo///')).toBe('/tmp/repo');
    expect(normalizeWorkspacePath('/tmp/repo ')).toBe('/tmp/repo ');
    expect(normalizeWorkspacePath('/tmp/repo\\')).toBe('/tmp/repo\\');
    expect(normalizeWorkspacePath('C:\\work\\repo\\')).toBe('C:\\work\\repo');
    expect(isSameWorkspacePath('/tmp/repo', '/tmp/repo/')).toBe(true);
    expect(isSameWorkspacePath('/tmp/repo', '/tmp/repo ')).toBe(false);
    expect(matchesActiveWorkspace('/private/var/repo', '/var/repo', '/private/var/repo')).toBe(true);
  });
});

describe('SwarmStore experience slice & isolation', () => {
  it('loads workspace experiences on bootstrap, switches workspaces without frame-1 leak, and clears in solo chat', async () => {
    const h = createKernelTestHarness();
    const dirA = makeTempWorkspace('swarm-exp-a-');
    const dirB = makeTempWorkspace('swarm-exp-b-');
    const taskA = await h.client.call('task/create', { title: 'Task A', projectDir: dirA, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'Task B', projectDir: dirB, lead: LEAD_MODEL, permission: 'auto_edit' });
    const soloTask = await h.client.call('task/create', { title: 'Solo', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit' });

    await h.client.call('experience/create', { projectDir: dirA, scope: 'shared', category: 'convention', title: 'A规约', detail: 'A细节' });
    await h.client.call('experience/create', { projectDir: dirB, scope: 'shared', category: 'pitfall', title: 'B坑点', detail: 'B细节' });

    let ctx!: SwarmContextValue;
    const frames: { dir: string | null; titles: string[] }[] = [];
    function Probe() {
      ctx = useSwarm();
      const slice: ExperienceSlice = useExperienceSlice();
      useLayoutEffect(() => {
        frames.push({ dir: slice.activeProjectDir, titles: slice.experienceEntries.map((e) => e.title) });
      });
      return null;
    }

    const { unmount } = render(<SwarmProvider injectedClient={h.client}><Probe /></SwarmProvider>);
    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      await act(async () => { await ctx.selectTask(taskA.task.id); });
      await waitFor(() => expect(ctx.experienceEntries.map((e) => e.title)).toEqual(['A规约']));

      frames.length = 0;
      await act(async () => { await ctx.selectTask(taskB.task.id); });
      await waitFor(() => expect(ctx.experienceEntries.map((e) => e.title)).toEqual(['B坑点']));
      // Never saw A规约 under dirB on frame 1
      expect(frames.some((f) => f.dir === dirB && f.titles.includes('A规约'))).toBe(false);

      frames.length = 0;
      await act(async () => { await ctx.selectTask(soloTask.task.id); });
      await waitFor(() => expect(ctx.activeProjectDir).toBeNull());
      expect(ctx.experienceEntries).toEqual([]);
      expect(frames.some((f) => f.dir === null && f.titles.length > 0)).toBe(false);
    } finally {
      unmount();
      await h.dispose();
    }
  });

  it('auto-refreshes on experience/updated for active workspace, ignores others, and discards stale list responses', async () => {
    const h = createKernelTestHarness();
    const dirA = makeTempWorkspace('swarm-exp-live-a-');
    const dirB = makeTempWorkspace('swarm-exp-live-b-');
    const taskA = await h.client.call('task/create', { title: 'A', projectDir: dirA, lead: LEAD_MODEL, permission: 'auto_edit' });
    const taskB = await h.client.call('task/create', { title: 'B', projectDir: dirB, lead: LEAD_MODEL, permission: 'auto_edit' });

    let releaseSlowA: (() => void) | null = null;
    let delayNextA = false;
    const wrapped = wrapKernelClient(withRpcOverrides(h.client, {
      'experience/list': async (result, params) => {
        if (delayNextA && params.projectDir === dirA) {
          delayNextA = false;
          await new Promise<void>((r) => { releaseSlowA = r; });
        }
        return result;
      },
    }));

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={wrapped.client}><Probe /></SwarmProvider>);
    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      await act(async () => { await ctx.selectTask(taskA.task.id); });
      await waitFor(() => expect(ctx.activeProjectDir).toBe(dirA));

      // Real-time update for active workspace triggers refresh
      await h.client.call('experience/create', { projectDir: dirA, scope: 'shared', category: 'playbook', title: '实时经验', detail: '内容' });
      await waitFor(() => expect(ctx.experienceEntries.some((e) => e.title === '实时经验')).toBe(true));

      // Event for other workspace is ignored
      const countBefore = ctx.experienceEntries.length;
      wrapped.emit('experience/updated', { projectDir: dirB, reason: 'created', entryId: 'exp_other' as ExperienceEntry['id'], scope: 'shared', seatHandle: null });
      expect(ctx.experienceEntries.length).toBe(countBefore);

      // Rapid switch A -> B discards slow response from A
      delayNextA = true;
      const slowRefresh = ctx.refreshExperiences();
      await waitFor(() => expect(releaseSlowA).not.toBeNull());
      await act(async () => { await ctx.selectTask(taskB.task.id); });
      await waitFor(() => expect(ctx.activeProjectDir).toBe(dirB));
      releaseSlowA!();
      await slowRefresh;
      expect(ctx.experienceEntries.some((e) => e.title === '实时经验')).toBe(false);
    } finally {
      unmount();
      await h.dispose();
    }
  });

  it('exposes full CRUD, standalone listExperiences, cleanup, export, canonical refresh, and undoExperience', async () => {
    const h = createKernelTestHarness();
    const dir = makeTempWorkspace('swarm-exp-crud-');
    const task = await h.client.call('task/create', { title: 'CRUD', projectDir: dir, lead: LEAD_MODEL, permission: 'auto_edit' });

    let ctx!: SwarmContextValue;
    function Probe() { ctx = useSwarm(); return null; }
    const { unmount } = render(<SwarmProvider injectedClient={h.client}><Probe /></SwarmProvider>);
    try {
      await waitFor(() => expect(ctx.loading).toBe(false));
      await act(async () => { await ctx.selectTask(task.task.id); });
      await waitFor(() => expect(ctx.activeProjectDir).toBe(dir));

      const created = await act(async () =>
        ctx.createExperience({ scope: 'seat', seatHandle: '前端', category: 'convention', title: '初始经验', detail: '初始细节' }),
      );
      await waitFor(() => expect(ctx.experienceEntries.some((e) => e.id === created.id)).toBe(true));

      const fetched = await ctx.getExperience(created.id);
      expect(fetched.title).toBe('初始经验');

      await act(async () => { await ctx.updateExperience(created.id, { title: '修订经验' }); });
      await waitFor(() => expect(ctx.experienceEntries.find((e) => e.id === created.id)?.title).toBe('修订经验'));

      await act(async () => { await ctx.setExperiencePinned(created.id, true); });
      await waitFor(() => expect(ctx.experienceEntries.find((e) => e.id === created.id)?.pinned).toBe(true));

      await act(async () => { await ctx.promoteExperience(created.id); });
      await waitFor(() => expect(ctx.experienceEntries.find((e) => e.id === created.id)?.scope).toBe('shared'));

      await act(async () => { await ctx.setExperienceStatus(created.id, 'expired'); });
      await waitFor(() => expect(ctx.experienceEntries.find((e) => e.id === created.id)?.status).toBe('expired'));

      const listed: ExperienceListResult = await ctx.listExperiences({ scope: 'shared' });
      expect(listed.entries.some((e) => e.id === created.id)).toBe(true);

      const dryCleanup = await ctx.cleanupExperiences({ dryRun: true });
      expect(dryCleanup.dryRun).toBe(true);

      const exported = await ctx.exportExperiences();
      expect(exported.files.length).toBeGreaterThanOrEqual(0);
      expect(exported.exportDir).toBeTruthy();

      // Canonical path refresh (realPath) updates active store
      const realDir = fs.realpathSync(dir) as AbsPath;
      const refreshed = await act(async () => ctx.refreshExperiences({ projectDir: realDir }));
      expect(refreshed?.projectDir).toBe(realDir);

      // Delete & verify removal
      await act(async () => { await ctx.deleteExperience(created.id); });
      await waitFor(() => expect(ctx.experienceEntries.some((e) => e.id === created.id)).toBe(false));

      // Agent records experience via MCP tool -> board event -> undoExperience reverts
      const leadSeat = task.seats.find((s) => s.role === 'lead')!;
      await act(async () => {
        await h.orch.handleMcpTool(
          { taskId: task.task.id, seatId: leadSeat.id, role: 'lead' },
          'experience_record',
          { action: 'create', scope: 'seat', category: 'playbook', title: '可撤销', detail: '测试' },
        );
      });
      let expSeq: BoardSeq | null = null;
      await waitFor(() => {
        const ev = ctx.boardEvents.find((e) => parseExperienceRecordedEvent(e)?.title === '可撤销');
        expect(ev).toBeDefined();
        expSeq = ev!.seq;
      });
      const undoRes = await act(async () => ctx.undoExperience(task.task.id, expSeq!));
      expect(undoRes.undone).toBe(true);
    } finally {
      unmount();
      await h.dispose();
    }
  });

  it('triggers fallback refresh on mutation when experience/updated event is missing', async () => {
    const h = createKernelTestHarness();
    const dir = makeTempWorkspace('swarm-exp-fallback-');
    const task = await h.client.call('task/create', { title: 'FB', projectDir: dir, lead: LEAD_MODEL, permission: 'auto_edit' });
    const entry = await h.client.call('experience/create', { projectDir: dir, scope: 'shared', category: 'convention', title: '原标题', detail: '原内容' });

    let listCalls = 0;
    const baseClient = withRpcOverrides(h.client, {
      'experience/list': (res) => { listCalls++; return res; },
    });
    // Suppress experience/updated events to force fallback refresh path
    const silentClient = {
      call: baseClient.call.bind(baseClient),
      on: ((event: string, listener: (...args: unknown[]) => void) =>
        event === 'experience/updated' ? () => {} : baseClient.on(event as never, listener as never)) as typeof baseClient.on,
    };

    let actions!: ReturnType<typeof useSwarmActions>;
    let slice!: ExperienceSlice;
    function Probe() {
      actions = useSwarmActions();
      slice = useExperienceSlice();
      return null;
    }

    const { unmount } = render(<SwarmProvider injectedClient={silentClient}><Probe /></SwarmProvider>);
    try {
      await waitFor(() => expect(slice.experienceEntries.some((e) => e.id === entry.id)).toBe(true));
      const beforeCalls = listCalls;
      await act(async () => { await actions.updateExperience(entry.id, { title: '兜底刷新标题' }); });
      await waitFor(() => expect(slice.experienceEntries.find((e) => e.id === entry.id)?.title).toBe('兜底刷新标题'));
      expect(listCalls).toBeGreaterThan(beforeCalls);
    } finally {
      unmount();
      await h.dispose();
    }
  });
});
