import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
import type {
  ApprovalId,
  ApprovalRequest,
  AskUserGatePayload,
  BoardEvent,
  BoardSeq,
  BrainstormPayload,
  CommandParams,
  CommandResult,
  EngineSessionId,
  FieldRecord,
  QueuedMessageId,
  QuotaBlockedPayload,
  ReviewEscalationPayload,
  SeatId,
  StaffingProposalPayload,
  TaskId,
} from '@swarmide/shared';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider } from '../store/SwarmContext';
import { MarkdownContent } from './MarkdownContent';
import { CompactCollabEvent } from './timeline/CompactCollabEvent';
import { ReasoningBlock } from './timeline/ReasoningBlock';
import { QueueBar } from './timeline/QueueBar';
import { AskUserWizard } from './cards/AskUserPanel';
import { BrainstormCard } from './cards/BrainstormCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { StaffingCard } from './cards/StaffingCard';
import { FieldRecordCard } from './cards/FieldRecordCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { ApprovalCard } from './cards/ApprovalCard';
import { deriveSeatDoing } from './RightPanel';

const asTaskId = (s: string) => s as TaskId;
const asSeatId = (s: string) => s as SeatId;
const asSeq = (n: number) => n as BoardSeq;
const asApprovalId = (s: string) => s as ApprovalId;
const asSessionId = (s: string) => s as EngineSessionId;
const asQueueId = (s: string) => s as QueuedMessageId;

beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });
afterEach(() => { delete window.swarmDesktop; });

describe('Unified Markdown rendering across user-visible desktop surfaces', () => {
  it('MarkdownContent supports compact, preserveLineBreaks (skipping list subtrees), inline, and interactiveLinks=false', async () => {
    const openFileAt = vi.fn().mockResolvedValue({ ok: true });
    window.swarmDesktop = { openFileAt } as unknown as SwarmDesktopApi;

    const { container, rerender } = render(
      <MarkdownContent content={'第一行 **加粗** @ui-eng\n第二行见 [App.tsx](file:///Users/x/App.tsx#L12)\n\n- first\n  continued\n- second'} compact preserveLineBreaks />,
    );
    expect(container.querySelector('strong')).toHaveTextContent('加粗');
    expect(container.querySelector('p br')).not.toBeNull();
    expect(container.querySelectorAll('li')[0]?.querySelector('br')).toBeNull();
    expect(screen.getByTestId('markdown-mention')).toHaveTextContent('@ui-eng');
    await userEvent.click(screen.getByTestId('markdown-file-link'));
    expect(openFileAt).toHaveBeenCalledWith('/Users/x/App.tsx', 12);

    rerender(<MarkdownContent content={'请看 **要点** `npm test` [App.tsx](file:///Users/x/App.tsx#L5)'} inline interactiveLinks={false} />);
    expect(container.querySelector('p, a')).toBeNull();
    expect(container.querySelector('strong')).toHaveTextContent('要点');
    expect(container.querySelector('code')).toHaveTextContent('npm test');
    expect(container.textContent).not.toContain('file://');

    rerender(<MarkdownContent content="见 [App.tsx](file:///Users/x/App.tsx#L10) 和 [docs](https://example.com)" interactiveLinks={false} />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('App.tsx');
  });

  it('TimelineView renders plain user bubble (with @mention & local link), Markdown ask_user, and inline system pill', async () => {
    const openFileAt = vi.fn().mockResolvedValue({ ok: true });
    window.swarmDesktop = { openFileAt } as unknown as SwarmDesktopApi;
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const taskId = seed.taskSoloId;

    const userEv: BoardEvent = {
      taskId, seq: asSeq(910), kind: 'user_message', from: { kind: 'user' }, to: [],
      body: '请 @ui-eng 检查 **缓存逻辑** 和 [cache.ts](file:///Users/x/cache.ts#L8)\n第二行保留换行\n\n- 清理过期键',
      refs: [], fromSnapshot: null, payload: null, turnId: null, createdAt: Date.now(),
    };
    const askEv: BoardEvent = {
      taskId, seq: asSeq(911), kind: 'gate', from: { kind: 'seat', seatId: seed.soloLeadId }, to: [], body: 'ask_user', refs: [],
      fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
      payload: { type: 'ask_user', status: 'pending', question: '是否保留 **旧版** `LRU` 并更新 [cache.ts](file:///Users/x/cache.ts#L20)？', options: ['保留 **LRU**', '切换 `SQLite`'], seatHandle: '主理' },
      turnId: null, createdAt: Date.now() + 10,
    };
    const sysEv: BoardEvent = {
      taskId, seq: asSeq(912), kind: 'system', from: { kind: 'kernel' }, to: [],
      body: '已通知 @ui-eng 查看 **构建日志** [build.log](file:///Users/x/build.log#L3)',
      refs: [], fromSnapshot: null, payload: null, turnId: null, createdAt: Date.now() + 20,
    };

    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'board/page' && (params as CommandParams<'board/page'>).taskId === taskId) {
        return [...((await fb()) as BoardEvent[]), userEv, askEv, sysEv] as CommandResult<typeof m>;
      }
      if (m === 'task/get' && (params as CommandParams<'task/get'>).taskId === taskId) {
        const snap = (await fb()) as CommandResult<'task/get'>;
        return { ...snap, pendingApprovals: [], pendingDecisionGates: [{ seq: askEv.seq, kind: 'ask_user', title: 'ask_user', createdAt: askEv.createdAt, event: askEv }] } as CommandResult<typeof m>;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('sidebar-task-task-solo-cache'));

    const userRow = await waitFor(() => { const el = document.getElementById('board-seq-910'); expect(el).not.toBeNull(); return el!; });
    const bubble = within(userRow).getByTestId('user-message-bubble');
    expect(bubble.querySelector('strong, li, pre')).toBeNull();
    expect(within(bubble).getByTestId('plain-message-text').textContent).toContain('**缓存逻辑**');
    expect(within(bubble).getByTestId('markdown-mention')).toHaveTextContent('@ui-eng');
    await user.click(within(bubble).getByTestId('markdown-file-link'));
    expect(openFileAt).toHaveBeenCalledWith('/Users/x/cache.ts', 8);

    // 待回答提问只在输入框上方的问答面板展示，时间线不重复渲染整张卡片。
    const askPanel = await screen.findByTestId('ask-user-panel');
    expect(document.getElementById('board-seq-911')).toBeNull();
    expect(within(askPanel).getByTestId('ask-user-question').querySelector('strong')).toHaveTextContent('旧版');
    expect(within(askPanel).getByTestId('ask-user-question').querySelector('code')).toHaveTextContent('LRU');
    expect(within(askPanel).getByRole('button', { name: /提交回答/ })).toBeInTheDocument();
    expect(screen.queryByTestId('composer-action-dock')).not.toBeInTheDocument();

    const pill = document.getElementById('board-seq-912')!;
    expect(pill).toHaveAttribute('data-testid', 'system-notice');
    expect(pill.querySelector('p')).toBeNull();
    expect(pill.querySelector('strong')).toHaveTextContent('构建日志');
  });

  it('CompactCollabEvent and ReasoningBlock render Markdown (not raw <pre>)', async () => {
    const user = userEvent.setup();
    const engId = asSeatId('seat-eng');
    const revId = asSeatId('seat-rev');
    const handleOf = (id: SeatId) => (id === engId ? 'kernel-eng' : 'reviewer');

    render(
      <>
        <CompactCollabEvent
          ev={{ taskId: asTaskId('t1'), seq: asSeq(10), kind: 'review_request', from: { kind: 'seat', seatId: engId }, to: [revId], body: '提交：**修复白名单**，详见 [policy.ts](file:///Users/x/policy.ts#L42)\n- `allowlist`', refs: [], fromSnapshot: { handle: 'kernel-eng', modelId: 'gpt-6.2', backend: 'codex' }, payload: { round: 1, deliverySha: 'abcdef1' }, turnId: null, createdAt: 1000 }}
          handleOf={handleOf} isHighlighted={false}
        />
        <CompactCollabEvent
          ev={{ taskId: asTaskId('t1'), seq: asSeq(11), kind: 'review_verdict', from: { kind: 'seat', seatId: revId }, to: [engId], body: '结论：**退回修改**\n- `shell-safety.ts`', refs: [], fromSnapshot: { handle: 'reviewer', modelId: 'claude-opus', backend: 'claude-code' }, payload: { round: 1, verdict: 'changes_requested', blockers: [{}], suggestions: [] }, turnId: null, createdAt: 2000 }}
          handleOf={handleOf} isHighlighted={false}
        />
        <ReasoningBlock text={'先确认 **核心约束**：\n- 不修改 `packages/kernel`'} />
      </>,
    );

    const reqEl = screen.getByTestId('compact-review_request');
    await user.click(within(reqEl).getByRole('button'));
    expect(reqEl.querySelector('pre')).toBeNull();
    expect(reqEl.querySelector('strong')).toHaveTextContent('修复白名单');
    expect(within(reqEl).getByTestId('markdown-file-link')).toHaveTextContent('policy.ts');

    const verdictEl = screen.getByTestId('compact-review_verdict');
    await user.click(within(verdictEl).getByRole('button'));
    expect(verdictEl.querySelector('strong')).toHaveTextContent('退回修改');

    await user.click(screen.getByRole('button', { name: /思考过程/ }));
    expect(screen.getByTestId('reasoning-block-content').querySelector('strong')).toHaveTextContent('核心约束');
  });

  it('Decision cards, QueueBar, and ApprovalCard render Markdown vs literal shell commands cleanly', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const brainstorm: BrainstormPayload = { type: 'brainstorm', status: 'ready', topic: '重构 **渲染管线**', proposals: [{ id: 'p1', seatId: asSeatId('s1'), handle: 'ui-eng', backend: 'antigravity', modelId: 'gemini-4-neon', title: '复用 `MarkdownContent`', summary: '接入 **Streamdown**。', pros: ['保留 `@handle`'], tradeoffs: ['适配 **compact**'], status: 'submitted' }] };
    const escalation: ReviewEscalationPayload = { type: 'review_escalation', status: 'pending', assignmentId: 'asg-1', authorHandle: 'ui-eng', checkerHandle: 'reviewer', round: 2, reviewedSha: '1234567', blockers: [{ file: 'TimelineView.tsx', line: 10, why: '未渲染 **Markdown**', repro: '输入 `npm test`' }], suggestions: ['补充 `MarkdownCoverage`'] };
    const staffing: StaffingProposalPayload = { type: 'staffing_proposal', status: 'pending', rationale: '拆分为 **前端渲染** 与 `独立审查`。', rows: [{ handle: 'ui-eng', charter: { responsibility: '负责 `apps/desktop/` 的 **Markdown**', deliverables: [], ownedPaths: ['apps/desktop/'], forbidden: [], autoApproveCommands: [] }, model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }, permission: 'auto_edit', access: 'write', checks: [], candidateId: null }] };
    const fieldRecord: FieldRecord = { id: 'fr-1' as FieldRecord['id'], candidateId: 'cand-1' as FieldRecord['candidateId'], taskId: asTaskId('t1'), seatHandle: 'ui-eng', summary: '完成 **Markdown** 与 `vitest`。', metrics: { reviewRounds: 1, blockersRaised: 0, blockersUpheld: 0, wallMinutes: 10, outputTokens: 1200 }, confirmedByUser: true, createdAt: 1000 };
    const quota: QuotaBlockedPayload = { type: 'quota_blocked', status: 'pending', seatId: asSeatId('s-lead'), seatHandle: '主理', backend: 'claude-code', modelId: 'claude-opus-5-5', resetsAt: null, reason: '**5 小时窗口** 已用尽。' };
    const approval: ApprovalRequest = { id: asApprovalId('ap-raw'), taskId: asTaskId('t1'), seatId: asSeatId('s-lead'), sessionId: asSessionId('sess-1'), backend: 'claude-code', nativeRequestId: 'nr', kind: 'command', title: 'Run echo', command: 'echo "**literal_glob**" && ls *.ts', paths: [], cwd: '/tmp' as never, hardGate: false, rawInput: {}, state: 'pending', decidedBy: null, createdAt: 1000, decidedAt: null };

    const { container } = render(
      <SwarmProvider injectedClient={h.client}>
        <BrainstormCard payload={brainstorm} />
        <ReviewEscalationCard taskId={asTaskId('t1')} gateSeq={asSeq(50)} payload={escalation} />
        <StaffingCard taskId={asTaskId('t1')} proposalSeq={asSeq(51)} payload={staffing} />
        <FieldRecordCard record={fieldRecord} />
        <QuotaBlockedCard taskId={asTaskId('t1')} gateSeq={asSeq(52)} payload={quota} />
        <QueueBar items={[{ id: asQueueId('q-1'), taskId: asTaskId('t1'), seatId: asSeatId('s-lead'), clientMessageId: 'cm-1', focusSeatId: null, reason: 'steer_unsupported', text: '修 **气泡样式** 并跑 `npm test`', mentions: [], attachments: [], route: { mode: 'lead', mentions: [] }, rejections: [], createdAt: 1000, updatedAt: 1000, sendNowAt: null }]} onEdit={vi.fn()} onDelete={vi.fn()} onSendNow={vi.fn()} />
        <ApprovalCard approval={approval} />
      </SwarmProvider>,
    );

    await screen.findByTestId('composer-queue-bar');
    const strongTexts = Array.from(container.querySelectorAll('strong')).map((el) => el.textContent);
    expect(strongTexts).toEqual(expect.arrayContaining(['渲染管线', 'Streamdown', 'Markdown', '前端渲染', '5 小时窗口', '气泡样式']));
    expect(screen.getByTestId('queue-item-q-1').querySelector('p')).toBeNull();
    const apCard = screen.getByTestId('approval-card-ap-raw');
    expect(apCard.querySelector('strong')).toBeNull();
    expect(apCard).toHaveTextContent('echo "**literal_glob**" && ls *.ts');

    const { container: rc } = render(
      <SwarmProvider injectedClient={h.client}>
        <ReviewEscalationCard taskId={asTaskId('t1')} gateSeq={asSeq(53)} payload={{ ...escalation, status: 'resolved', resolution: '已 **退回重做** 并检查 `TimelineView.tsx`' }} />
      </SwarmProvider>,
    );
    await user.click(within(rc).getByRole('button'));
    expect(rc.querySelector('strong')).toHaveTextContent('退回重做');
  });

  it('inline mode emits strictly valid phrasing content (zero block/table/input/anchor inside buttons) & deriveSeatDoing preserves full Markdown', () => {
    const FORBIDDEN = 'div, p, h1, h2, h3, h4, h5, h6, ul, ol, li, table, tr, th, td, blockquote, pre, hr, input, button, select, textarea, img';
    expect(renderToStaticMarkup(<MarkdownContent content="普通 **加粗** 段落" inline />)).not.toMatch(/<(?:div|p)\b/i);

    const payload: AskUserGatePayload = { type: 'ask_user', status: 'pending', question: '请选择 **方案**', options: ['- [ ] checkbox', '- [x] done [spec](file:///Users/x/spec.md#L1)'] };
    const wizard = <AskUserWizard payload={payload} askerHandle="ui-eng" onSubmit={vi.fn()} onCancel={vi.fn()} />;
    expect(renderToStaticMarkup(wizard)).not.toMatch(/<input\b[^>]*type="checkbox"/i);
    const { unmount } = render(wizard);
    expect(screen.getByTestId('ask-user-option-0').querySelector(`${FORBIDDEN}, a`)).toBeNull();
    expect(screen.getByTestId('ask-user-option-1').querySelector(`${FORBIDDEN}, a`)).toBeNull();
    expect(screen.getByTestId('ask-user-option-0')).toHaveTextContent('☐');
    expect(screen.getByTestId('ask-user-option-1')).toHaveTextContent('☑');
    unmount();

    const { container } = render(
      <QueueBar
        items={[{ id: asQueueId('q-t'), taskId: asTaskId('t1'), seatId: asSeatId('s1'), clientMessageId: 'cm-t', focusSeatId: null, reason: 'steer_unsupported', text: '##### title\n\n| A | B |\n| - | - |\n| **v1** | `v2` |\n\n- [ ] todo\n\n```ts\nconst a = 1;\n```', mentions: [], attachments: [], route: { mode: 'lead', mentions: [] }, rejections: [], createdAt: 1000, updatedAt: 1000, sendNowAt: null }]}
        onEdit={vi.fn()} onDelete={vi.fn()} onSendNow={vi.fn()}
      />,
    );
    const mdRoot = within(container).getByTestId('swarm-markdown');
    expect(mdRoot.querySelector(FORBIDDEN)).toBeNull();
    expect(mdRoot).toHaveTextContent('v1');
    expect(mdRoot).toHaveTextContent('const a = 1;');

    const longMd = '重构 `MarkdownContent.tsx` 的 **内联模式**';
    expect(deriveSeatDoing({ id: asSeatId('s1'), runtime: 'running' } as never, undefined, [], { seatId: asSeatId('s1'), assignmentId: 'a1', title: longMd, state: 'working', reviewRound: 0 } as never)).toBe(longMd);
  });
});
