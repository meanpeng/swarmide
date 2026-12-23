import { afterAll, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssignmentId, DeliverySummary, Seat } from '@swarmide/shared';
import { databaseForTest } from '../../../../../packages/kernel/test/helpers/kernel';
import { App } from '../App';
import {
  createKernelTestHarness,
  createTempGitRepo,
  seedStandardWorkspace,
  withRpcOverrides,
  type TempGitRepo,
} from '../test/kernelTestHarness';
import { MergePreviewCard } from './cards/MergePreviewCard';
import { CodeDiffViewer } from './CodeDiffViewer';
import { deriveSeatDoing } from './RightPanel';
import { deliveryColumnOf, groupDeliveries } from '../lib/deliveryView';
import { renderWithSwarm } from '../test/componentTestHelpers';
import { SwarmProvider } from '../store/SwarmContext';

interface SharedRepo {
  repo: TempGitRepo;
  shaMerged: string;
  shaChangesReq: string;
  shaInReview: string;
  shaAccepted: string;
  shaRr1: string;
  integrationPath: string;
  candidateSha: string;
}

let sharedRepo: SharedRepo | null = null;

function ensureSharedRepo(): SharedRepo {
  if (sharedRepo) return sharedRepo;
  const lines = (mod: boolean) =>
    Array.from({ length: 145 }, (_, i) => {
      const n = i + 1;
      if (n === 134) return mod ? '    throw new ConflictError("Stale revision");' : '    const next = { ...prev, ...patch };';
      if (n === 140) return mod ? '    this.emitDelta(id, next); this.states.set(id, next);' : '    this.states.set(id, next);';
      return `  // line ${n}`;
    }).join('\n') + '\n';

  const repo = createTempGitRepo(
    {
      'src/server/motionState.ts': lines(false),
      'src/ui/CardMotion.tsx': 'export function CardMotion() { return null; }\n',
      'src/server/cache.ts': 'export const TTL = 30;\nexport const MAX = 100;\n',
      'src/server/api.ts': 'export function handle(req: unknown) { return req; }\n',
      'packages/kernel/src/policy.ts': 'export function matchAllowlist(cmd: string) { return cmd.length > 0; }\n',
    },
    { autoCleanup: false },
  );

  const shaMerged = repo.commitFile('src/server/cache.ts', 'export const TTL = 300;\nexport const MAX = 100;\n', 'feat: cache TTL');
  repo.git('checkout', '-b', 'delivery/ui-1', 'main');
  const shaChangesReq = repo.commitFile('src/server/motionState.ts', lines(true), 'feat: motionState');
  repo.git('checkout', '-b', 'delivery/ui-2', 'main');
  const shaInReview = repo.commitFile(
    'src/ui/CardMotion.tsx',
    'export function CardMotion({ open }: { open: boolean }) { return open ? "open" : "closed"; }\n',
    'feat: motion',
  );
  repo.git('checkout', '-b', 'delivery/ui-3', 'main');
  const shaAccepted = repo.commitFile(
    'src/server/api.ts',
    'export function handle(req: unknown) { if (!req) throw new Error(); return req; }\n',
    'feat: api',
  );
  repo.git('checkout', '-b', 'delivery/rr-1', 'main');
  const shaRr1 = repo.commitFile(
    'packages/kernel/src/policy.ts',
    'export function matchAllowlist(cmd: string) { return cmd.trim().length > 0; }\n',
    'fix: policy',
  );
  repo.git('checkout', 'main');
  const integrationPath = `${repo.repoDir}/.swarm-integration-wt`;
  repo.git('worktree', 'add', '-b', 'swarm/ui/_integration', integrationPath, 'delivery/ui-3');
  const candidateSha = repo.git('-C', integrationPath, 'rev-parse', 'HEAD');
  repo.writeFile('src/server/cache.ts', 'export const TTL = 300;\nexport const MAX = 200;\n');
  return (sharedRepo = { repo, shaMerged, shaChangesReq, shaInReview, shaAccepted, shaRr1, integrationPath, candidateSha });
}

afterAll(() => {
  sharedRepo?.repo.cleanup();
  sharedRepo = null;
});

async function seedRealDeliveryWorkspace(opts: { includeReviewReplay?: boolean } = {}) {
  const { repo, shaMerged, shaChangesReq, shaInReview, shaAccepted, shaRr1, integrationPath, candidateSha } = ensureSharedRepo();
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, {
    projectDir: repo.repoDir,
    includeReviewReplay: opts.includeReviewReplay,
    withoutPendingItems: true,
  });
  const now = Date.now();
  const db = databaseForTest(h.store);
  h.store.tx(() => {
    h.store.tasks.updateTask(seed.taskUiId, { baseSha: shaMerged, integrationBranch: 'swarm/ui/_integration' }, now);
    h.store.tasks.updateTaskExt(seed.taskUiId, { nonGit: false, repoRoot: repo.repoDir, targetBranch: 'main' });
    db.run('DELETE FROM worktrees WHERE task_id = ? AND seat_id IS NULL', seed.taskUiId);
    h.store.runtime.insertWorktree({
      taskId: seed.taskUiId,
      seatId: null,
      repoRoot: repo.repoDir,
      path: integrationPath as never,
      branch: 'swarm/ui/_integration',
      baseSha: shaMerged,
      headSha: candidateSha,
      dirty: false,
      clonedDeps: [],
      state: 'ready',
      createdAt: now - 3600_000,
    });
    db.run('DELETE FROM assignments WHERE task_id = ? AND id = ?', seed.taskUiId, 'asg-backend-motion');
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-1' as AssignmentId, { deliverySha: shaChangesReq }, now - 6 * 60_000);
    db.run('UPDATE review_verdicts SET reviewed_sha = ? WHERE task_id = ? AND assignment_id = ?', shaChangesReq, seed.taskUiId, 'asg-ui-1');
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-2' as AssignmentId, { deliverySha: shaInReview }, now - 3 * 60_000);
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-3' as AssignmentId, { deliverySha: shaAccepted }, now - 20 * 60_000);
    h.store.workflow.insertAssignment({
      title: '缓存 TTL 调整',
      id: 'asg-ui-4' as AssignmentId,
      taskId: seed.taskUiId,
      seatId: seed.backendId,
      brief: '缓存 TTL 调整',
      state: 'accepted',
      reviewRound: 1,
      checkerSeatIds: [seed.reviewerId],
      deliverySha: shaMerged,
      createdAt: now - 120 * 60_000,
      updatedAt: now - 90 * 60_000,
    });
    if (seed.taskReplayId) {
      h.store.tasks.updateTask(seed.taskReplayId, { baseSha: shaMerged }, now - 30_000);
      h.store.tasks.updateTaskExt(seed.taskReplayId, { nonGit: false, repoRoot: repo.repoDir, targetBranch: 'main' });
      h.store.workflow.updateAssignment(seed.taskReplayId, 'asg_rr1' as AssignmentId, { deliverySha: shaRr1 }, now - 40 * 60_000);
    }
  });
  return { h, seed, repo, candidateSha };
}

const getViewTab = (name: 'Diff' | '看板') => screen.queryByRole('tab', { name }) ?? screen.getByRole('button', { name });

describe('Delivery workbench: helpers, sidebar status, DiffView, BoardView & MergePreviewCard', () => {
  it('delivery helpers, sidebar failed status & member card brief work accurately', async () => {
    expect(deliveryColumnOf('arbitrating')).toBe('changes_requested');
    expect(deliveryColumnOf('needs_user')).toBe('changes_requested');
    const mk = (id: string, status: DeliverySummary['status'], updatedAt: number) =>
      ({ assignmentId: id, status, updatedAt }) as DeliverySummary;
    expect(
      groupDeliveries([mk('a', 'working', 1), mk('b', 'needs_user', 2), mk('c', 'changes_requested', 5)]).changes_requested.map(
        (d) => d.assignmentId,
      ),
    ).toEqual(['c', 'b']);
    expect(
      deriveSeatDoing({ id: 's1', runtime: 'idle' } as Seat, undefined, {
        authorSeatId: 's1',
        assignmentId: 'a1',
        title: '实现登录',
        state: 'in_review',
        reviewRound: 2,
        updatedAt: 1,
      } as never),
    ).toBe('实现登录 · 第 2 轮审查中');

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    h.store.tasks.updateSeat(seed.taskSoloId, seed.soloLeadId, { runtime: 'failed', statusReason: '模拟失败' });
    render(<App injectedClient={h.client} />);
    const row = await screen.findByTestId(`sidebar-task-${seed.taskSoloId}`);
    await waitFor(() => expect(within(row).getByTestId(`sidebar-task-status-${seed.taskSoloId}`)).toHaveAttribute('data-status', 'error'));
    await waitFor(() =>
      expect(screen.getByTestId(`seat-doing-${seed.backendId}`)).toHaveTextContent('motionState 增加乐观并发校验 · 第 1 轮被退回，待修改'),
    );
  });

  it('DiffView groups deliveries, switches diffs, locates blocker line notes, and handles missing files', async () => {
    const user = userEvent.setup();
    const { h, candidateSha } = await seedRealDeliveryWorkspace();
    const client = withRpcOverrides(h.client, {
      'delivery/list': (list) =>
        list.map((d) =>
          d.assignmentId === 'asg-ui-1'
            ? { ...d, blockers: [...d.blockers, { file: 'docs/elsewhere.md', line: 3, why: '文档没同步', repro: '读文档' }] }
            : d,
        ),
    });
    render(<App injectedClient={client} />);
    await screen.findByTestId('context-headline');
    await user.click(getViewTab('Diff'));

    const list = await screen.findByTestId('delivery-list');
    await within(list).findByTestId('delivery-item-asg-ui-1', undefined, { timeout: 4000 });
    for (const g of ['working', 'in_review', 'changes_requested', 'accepted', 'merged']) {
      expect(within(list).getByTestId(`delivery-group-${g}`)).toBeInTheDocument();
    }

    const blockers = await screen.findByTestId('delivery-blockers', undefined, { timeout: 4000 });
    await screen.findByTestId('code-diff-viewer', undefined, { timeout: 4000 });
    // Open blockers are on their lines without a click, and the files sit under their delivery in the list.
    expect(await screen.findByTestId('diff-line-note-134')).toBeInTheDocument();
    expect(within(within(list).getByTestId('diff-file-list')).getAllByRole('img', { name: '有未解决的审查阻断' })).not.toHaveLength(0);
    await user.click(within(blockers).getByTestId('blocker-0'));
    const note = await screen.findByTestId('diff-line-note-134');
    expect(note.previousElementSibling).toHaveAttribute('data-new-line', '134');
    await user.click(within(blockers).getByTestId('blocker-2'));
    expect(await within(blockers).findByRole('status')).toHaveTextContent('docs/elsewhere.md');

    await user.click(screen.getByTestId('delivery-item-asg-ui-4'));
    await waitFor(() => expect(screen.getByTestId('code-diff-viewer')).toHaveTextContent('export const TTL = 300;'), { timeout: 4000 });
    await user.click(screen.getByTestId('delivery-item-asg-ui-5'));
    expect(await screen.findByTestId('delivery-diff-unavailable')).toHaveTextContent('还没有可看的提交');
    await user.click(screen.getByTestId('delivery-item-workspace'));
    expect(await screen.findByTestId('git-commit-bar')).toBeInTheDocument();
    await user.click(screen.getByTestId('delivery-item-merge'));
    await waitFor(() => expect(screen.getByTestId('merge-candidate-sha')).toHaveTextContent(candidateSha.slice(0, 7)), { timeout: 4000 });
  }, 15_000);

  it('BoardView renders 5 columns (arbitrating in 需修改), jumps to Diff on card click, and toggles EventLog', async () => {
    const user = userEvent.setup();
    const { h, seed } = await seedRealDeliveryWorkspace();
    h.store.workflow.updateAssignment(seed.taskUiId, 'asg-ui-2' as AssignmentId, { state: 'arbitrating' }, Date.now());
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline', {}, { timeout: 5000 });
    await user.click(getViewTab('看板'));

    const col = (id: string) => screen.getByTestId(`board-column-${id}`);
    await screen.findByTestId('delivery-card-asg-ui-1', {}, { timeout: 5000 });
    expect(within(col('working')).getByTestId('delivery-card-asg-ui-5')).toBeInTheDocument();
    expect(within(col('changes_requested')).getByTestId('delivery-card-asg-ui-2')).toHaveTextContent('主控仲裁中');
    expect(within(col('merged')).getByTestId('delivery-card-asg-ui-4')).toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: '事件日志' }));
    expect(await screen.findByText(/全部 \(/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '事件日志' }));

    await user.click(screen.getByTestId('delivery-card-asg-ui-3'));
    expect(await screen.findByTestId('delivery-header', {}, { timeout: 5000 })).toHaveTextContent('API 入参校验');
    expect(screen.getByTestId('delivery-item-asg-ui-3')).toHaveAttribute('aria-pressed', 'true');
  }, 15_000);

  it('MergePreviewCard refreshes on refreshKey change and stays quiet when no integration worktree exists', async () => {
    const { h, seed } = await seedRealDeliveryWorkspace();
    const spy = vi.spyOn(h.client, 'call');
    const previews = () => spy.mock.calls.filter(([m]) => m === 'merge/preview').length;
    const tree = (key: string) => (
      <SwarmProvider injectedClient={h.client}>
        <MergePreviewCard taskId={seed.taskUiId} autoRefresh refreshKey={key} />
      </SwarmProvider>
    );
    const { rerender, unmount } = render(tree('0:0'));
    await waitFor(() => expect(previews()).toBe(1));
    rerender(tree('0:0'));
    rerender(tree('1:0'));
    await waitFor(() => expect(previews()).toBe(2));
    unmount();

    const h2 = createKernelTestHarness();
    const s2 = await seedStandardWorkspace(h2, { withoutPendingItems: true });
    renderWithSwarm(h2.client, <MergePreviewCard taskId={s2.taskSoloId} autoRefresh />);
    expect(await screen.findByText('该任务尚未创建集成工作树，没有可合入的代码变更')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('CodeDiffViewer: expands past 600-row cap for lineNotes, preserves unchanged middle context in LCS edits, and highlights Go & lazy Ruby', async () => {
    const lines650 = Array.from({ length: 650 }, (_, i) => `+const line${i + 1} = ${i + 1};`).join('\n');
    const { unmount } = render(
      <CodeDiffViewer
        filePath="src/big.ts"
        unifiedDiff={`@@ -0,0 +1,650 @@\n${lines650}`}
        lineNotes={[{ line: 640, text: '第 640 行阻断' }]}
      />,
    );
    const note640 = screen.getByTestId('diff-line-note-640');
    expect(note640).toHaveTextContent('第 640 行阻断');
    expect(note640.previousElementSibling).toHaveAttribute('data-new-line', '640');
    unmount();

    const old501 = Array.from({ length: 501 }, (_, i) => `const row_${i + 1} = ${i + 1};`);
    const new501 = [...old501];
    new501[0] = 'const row_1 = 999;';
    new501[500] = 'const row_501 = 999;';
    const { container: c2, unmount: u2 } = render(
      <CodeDiffViewer filePath="src/edit501.ts" oldContent={old501.join('\n')} newContent={new501.join('\n')} />,
    );
    const ctxRows = Array.from(c2.querySelectorAll('[data-diff-kind="ctx"]')).map((el) => el.textContent);
    const delRows = Array.from(c2.querySelectorAll('[data-diff-kind="del"]')).map((el) => el.textContent);
    expect(ctxRows.some((t) => t?.includes('row_3 = 3;'))).toBe(true);
    expect(delRows.some((t) => t?.includes('row_3 = 3;'))).toBe(false);
    expect(delRows).toHaveLength(2);
    u2();

    for (const [fp, patch, asyncWait] of [
      ['internal/example.go', '@@ -1,2 +1,2 @@\n-package oldpkg\n+package main\n func Run() {}\n', false],
      ['infra/main.tf', '@@ -1,2 +1,2 @@\n-resource "aws_s3_bucket" "old" {}\n+resource "aws_s3_bucket" "prod" {}\n', false],
      ['cloud/outputs.hcl', '@@ -1,1 +1,1 @@\n-output "url" { value = "old" }\n+output "url" { value = "new" }\n', false],
      ['build/rules.bzl', '@@ -1,1 +1,1 @@\n-def old_rule(): pass\n+def new_rule(): return True\n', false],
      ['scripts/deploy.rb', '@@ -1,1 +1,1 @@\n-def old_run; end\n+def deploy_now; true; end\n', true],
      ['scripts/script.bat', '@@ -1,1 +1,1 @@\n-echo off\n+if exist a.txt echo ok\n', true],
      ['src/Main.fs', '@@ -1,1 +1,1 @@\n-let x = 1\n+let main () = 0\n', true],
      ['src/demo.jl', '@@ -1,1 +1,1 @@\n-x = 1\n+function run(x) return x end\n', true],
      ['specs/scenario.feature', '@@ -1,1 +1,1 @@\n-Feature: Old\n+Feature: Login\n', true],
    ] as const) {
      const { container, unmount: u } = render(<CodeDiffViewer filePath={fp} unifiedDiff={patch} />);
      if (asyncWait) await waitFor(() => expect(container.querySelector('.hljs-keyword')).not.toBeNull());
      else expect(container.querySelector('.hljs-keyword')).not.toBeNull();
      u();
    }
  });
});
