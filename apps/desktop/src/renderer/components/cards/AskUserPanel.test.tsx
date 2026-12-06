import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { parseGatePayload, type AskUserGatePayload, type BoardEvent, type BoardSeq, type TaskId } from '@swarmide/shared';
import { AskUserWizard, selectPendingUserAsk } from './AskUserPanel';
import { AskUserCard } from './AskUserCard';

const multi = (extra: Partial<AskUserGatePayload> = {}): AskUserGatePayload => parseGatePayload({
  type: 'ask_user', status: 'pending', question: '部署区域？（等 3 个问题）', askerHandle: '主控',
  questions: [
    { question: '部署区域？', options: ['华东', '(Recommended) 华北'] },
    { question: '需要哪些检查？', options: ['单测', 'E2E', '构建'], multiSelect: true },
    { question: '发布窗口？', options: ['今晚', '明早'], recommendedIndex: 1 },
  ],
  ...extra,
}) as AskUserGatePayload;

function setup(payload: AskUserGatePayload) {
  const onSubmit = vi.fn();
  const onCancel = vi.fn();
  const onPauseTimeout = vi.fn();
  const utils = render(<AskUserWizard payload={payload} onSubmit={onSubmit} onCancel={onCancel} onPauseTimeout={onPauseTimeout} />);
  return { ...utils, onSubmit, onCancel, onPauseTimeout };
}

const progress = () => screen.getByTestId('ask-user-progress').textContent;

describe('AskUserWizard', () => {
  it('single-select auto-advances, arrows allow re-selection, and the last question waits for a manual submit', async () => {
    const user = userEvent.setup();
    const { onSubmit } = setup(multi());
    expect(progress()).toBe('1/3');
    // 推荐项只显示一次标识，不叠加原文前缀。
    const rec = screen.getByTestId('ask-user-option-1');
    expect(within(rec).getByTestId('ask-user-recommended')).toHaveTextContent('Recommended');
    expect(rec).not.toHaveTextContent('(Recommended)');

    await user.click(screen.getByRole('radio', { name: /华东/ }));
    expect(progress()).toBe('2/3');
    // 多选不自动跳题。
    await user.click(screen.getByRole('checkbox', { name: /单测/ }));
    await user.click(screen.getByRole('checkbox', { name: /构建/ }));
    expect(progress()).toBe('2/3');
    await user.click(screen.getByTestId('ask-user-next-btn'));
    expect(progress()).toBe('3/3');
    expect(within(screen.getByTestId('ask-user-option-1')).getByTestId('ask-user-recommended')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: /明早/ }));
    expect(progress()).toBe('3/3');
    expect(screen.getByRole('radio', { name: /明早/ })).toHaveAttribute('aria-checked', 'true');
    expect(onSubmit).not.toHaveBeenCalled();

    // 回到第 1 题改选，再切回末题。
    await user.click(screen.getByRole('button', { name: '上一题' }));
    await user.click(screen.getByRole('button', { name: '上一题' }));
    expect(progress()).toBe('1/3');
    expect(screen.getByRole('radio', { name: /华东/ })).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('radio', { name: /华北/ }));
    expect(progress()).toBe('2/3');
    await user.click(screen.getByRole('button', { name: '下一题' }));
    expect(onSubmit).not.toHaveBeenCalled();

    await user.click(screen.getByTestId('ask-user-submit-btn'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith([
      { questionIndex: 0, selectedOptions: ['(Recommended) 华北'] },
      { questionIndex: 1, selectedOptions: ['单测', '构建'] },
      { questionIndex: 2, selectedOptions: ['明早'] },
    ]);
  });

  it('supports Skip and Other, and only enables submit once every question is answered or skipped', async () => {
    const user = userEvent.setup();
    const { onSubmit } = setup(multi());
    await user.click(screen.getByTestId('ask-user-skip'));
    expect(progress()).toBe('2/3');
    await user.type(screen.getByTestId('ask-user-custom-input'), '只要冒烟');
    expect(progress()).toBe('2/3');
    await user.click(screen.getByTestId('ask-user-next-btn'));
    expect(screen.getByTestId('ask-user-submit-btn')).toBeDisabled();
    expect(screen.getByTestId('ask-user-hint')).toHaveTextContent('还有 1 题未作答或跳过');
    await user.click(screen.getByTestId('ask-user-skip'));
    expect(progress()).toBe('3/3');
    expect(screen.getByTestId('ask-user-submit-btn')).toBeEnabled();
    expect(onSubmit).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    expect(onSubmit).toHaveBeenCalledWith([
      { questionIndex: 0, selectedOptions: [], skipped: true },
      { questionIndex: 1, selectedOptions: [], customText: '只要冒烟' },
      { questionIndex: 2, selectedOptions: [], skipped: true },
    ]);
  });

  it('keyboard: digits pick, arrows switch, Enter continues; on the last question Enter (page or Other) only focuses the submit button', async () => {
    const user = userEvent.setup();
    const { onSubmit } = setup(multi());
    await user.keyboard('2');
    expect(progress()).toBe('2/3');
    await user.keyboard('1');
    await user.keyboard('{ArrowLeft}');
    expect(progress()).toBe('1/3');
    await user.keyboard('{ArrowRight}{Enter}');
    expect(progress()).toBe('3/3');
    await user.keyboard('3');
    expect(screen.getByTestId('ask-user-custom-input')).toHaveFocus();
    await user.type(screen.getByTestId('ask-user-custom-input'), '周五{Enter}');
    // 末题 Other 回车不提交，只把焦点交给「提交回答」。
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('ask-user-submit-btn')).toHaveFocus();
    // 页面空白处回车同样不提交。
    act(() => { (document.activeElement as HTMLElement).blur(); });
    await user.keyboard('{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('ask-user-submit-btn')).toHaveFocus();
    // 用户在按钮上按回车 = 显式激活提交按钮。
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith([
      { questionIndex: 0, selectedOptions: ['(Recommended) 华北'] },
      { questionIndex: 1, selectedOptions: ['单测'] },
      { questionIndex: 2, selectedOptions: [], customText: '周五' },
    ]);
  });

  it('never hijacks keys aimed at buttons or inputs outside the panel', async () => {
    const user = userEvent.setup();
    const onOutside = vi.fn();
    const onSubmit = vi.fn();
    render(
      <>
        <button type="button" onClick={onOutside}>搜索</button>
        <AskUserWizard payload={multi()} onSubmit={onSubmit} onCancel={vi.fn()} />
      </>,
    );
    await user.click(screen.getByRole('radio', { name: /华东/ }));
    await user.click(screen.getByRole('checkbox', { name: /单测/ }));
    await user.click(screen.getByTestId('ask-user-next-btn'));
    await user.click(screen.getByRole('radio', { name: /今晚/ }));
    expect(screen.getByTestId('ask-user-submit-btn')).toBeEnabled();
    act(() => { screen.getByRole('button', { name: '搜索' }).focus(); });
    await user.keyboard('{Enter}');
    expect(onOutside).toHaveBeenCalledTimes(1);
    await user.keyboard('1{ArrowLeft}');
    expect(progress()).toBe('3/3');
    expect(screen.getByRole('radio', { name: /今晚/ })).toHaveAttribute('aria-checked', 'true');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps header and footer outside a height-bounded scroll body so long questions stay submittable', () => {
    const options = Array.from({ length: 24 }, (_, i) => `选项 ${i + 1}`);
    render(<AskUserWizard payload={parseGatePayload({ type: 'ask_user', status: 'pending', question: `${'很长的题干 '.repeat(200)}`, options, multiSelect: true }) as AskUserGatePayload} onSubmit={vi.fn()} onCancel={vi.fn()} />);
    const panel = screen.getByTestId('ask-user-panel');
    expect(panel.className).toContain('flex-col');
    expect(panel.className).toContain('max-h-full');
    const body = screen.getByTestId('ask-user-body');
    expect(body.className).toContain('min-h-0');
    expect(body.className).toContain('flex-1');
    expect(body.className).toContain('overflow-y-auto');
    expect(body).toContainElement(screen.getByTestId('ask-user-question'));
    expect(body).toContainElement(screen.getByTestId('ask-user-option-23'));
    expect(body).toContainElement(screen.getByTestId('ask-user-custom-input'));
    for (const id of ['ask-user-close', 'ask-user-toggle', 'ask-user-skip', 'ask-user-submit-btn']) {
      expect(body).not.toContainElement(screen.getByTestId(id));
    }
  });

  it('renders the countdown and pauses it exactly once on the first interaction', async () => {
    const user = userEvent.setup();
    const { onPauseTimeout, rerender, onSubmit, onCancel } = setup(multi({ autoResolveAt: Date.now() + 108_500, timeoutSeconds: 120 }));
    expect(screen.getByTestId('ask-user-countdown')).toHaveTextContent(/01:4\d 后按推荐继续/);
    await user.click(screen.getByRole('radio', { name: /华东/ }));
    await user.click(screen.getByRole('button', { name: '上一题' }));
    await user.click(screen.getByTestId('ask-user-skip'));
    await user.type(screen.getByTestId('ask-user-custom-input'), 'x');
    expect(onPauseTimeout).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('ask-user-countdown')).toHaveTextContent('已暂停自动提交');
    // 内核回推 timeoutPaused 后保持暂停态，且不再重复请求。
    rerender(<AskUserWizard payload={multi({ autoResolveAt: null, timeoutPaused: true })} onSubmit={onSubmit} onCancel={onCancel} onPauseTimeout={onPauseTimeout} />);
    expect(screen.getByTestId('ask-user-countdown')).toHaveTextContent('已暂停自动提交');
    await user.click(screen.getByRole('button', { name: '下一题' }));
    expect(onPauseTimeout).toHaveBeenCalledTimes(1);
  });

  it('ticks the countdown down in real time and does not pause when collapsing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const { onPauseTimeout } = setup(multi({ autoResolveAt: Date.now() + 120_000 }));
      expect(screen.getByTestId('ask-user-countdown')).toHaveTextContent('02:00 后按推荐继续');
      act(() => { vi.advanceTimersByTime(12_000); });
      expect(screen.getByTestId('ask-user-countdown')).toHaveTextContent('01:48 后按推荐继续');
      fireEvent.click(screen.getByRole('button', { name: '收起问答' }));
      expect(screen.getByTestId('ask-user-panel')).toHaveAttribute('data-collapsed', 'true');
      expect(screen.queryByTestId('ask-user-option-0')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '展开问答' }));
      expect(screen.getByTestId('ask-user-option-0')).toBeInTheDocument();
      expect(onPauseTimeout).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('close button cancels the question once and does not submit', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const onCancel = vi.fn(() => new Promise<void>((r) => { release = r; }));
    const onSubmit = vi.fn();
    const onPauseTimeout = vi.fn();
    render(<AskUserWizard payload={multi({ autoResolveAt: Date.now() + 60_000 })} onSubmit={onSubmit} onCancel={onCancel} onPauseTimeout={onPauseTimeout} />);
    await user.click(screen.getByTestId('ask-user-close'));
    expect(screen.getByTestId('ask-user-close')).toBeDisabled();
    await user.click(screen.getByTestId('ask-user-close'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onPauseTimeout).not.toHaveBeenCalled();
    await act(async () => { release(); });
  });
});

describe('selectPendingUserAsk', () => {
  const ev = (seq: number, payload: Record<string, unknown>): BoardEvent => ({
    taskId: 't1' as TaskId, seq: seq as BoardSeq, kind: 'gate', from: { kind: 'kernel' }, to: [], body: 'q', refs: [],
    fromSnapshot: null, payload, turnId: null, createdAt: seq,
  }) as BoardEvent;

  it('prefers authoritative pending gates, skips lead-owned and resolved asks, and picks the oldest', () => {
    const stale = ev(5, { type: 'ask_user', status: 'pending', question: 'old', options: [] });
    const leadOwned = ev(6, { type: 'ask_user', status: 'pending', question: 'lead', options: [], decisionOwner: 'lead' });
    const fresh = ev(8, { type: 'ask_user', status: 'pending', question: 'fresh', options: [] });
    const later = ev(9, { type: 'ask_user', status: 'pending', question: 'later', options: [] });
    expect(selectPendingUserAsk('t1' as TaskId, [{ event: later }, { event: fresh }], [stale])?.event.seq).toBe(8);
    expect(selectPendingUserAsk('t1' as TaskId, undefined, [leadOwned, stale])?.event.seq).toBe(5);
    expect(selectPendingUserAsk('t1' as TaskId, [], [stale])).toBeNull();
    expect(selectPendingUserAsk(null, undefined, [stale])).toBeNull();
  });
});

describe('AskUserCard receipts', () => {
  const resolved = (extra: Partial<AskUserGatePayload>): AskUserGatePayload => ({ ...multi(), status: 'resolved', ...extra });

  it('distinguishes user, timeout, lead and cancelled receipts and lists each answer when expanded', async () => {
    const user = userEvent.setup();
    const answers = [
      { questionIndex: 0, selectedOptions: ['华东'] },
      { questionIndex: 1, selectedOptions: ['单测'], customText: '另跑冒烟' },
      { questionIndex: 2, selectedOptions: [], skipped: true },
    ];
    const { rerender } = render(<AskUserCard payload={resolved({ resolvedBy: 'user', answers })} askerHandle="主控" />);
    const receipt = screen.getByTestId('ask-user-receipt');
    expect(receipt).toHaveTextContent('已回答 @主控');
    await user.click(within(receipt).getByRole('button'));
    expect(within(receipt).getByTestId('ask-user-receipt-q-0')).toHaveTextContent('华东');
    expect(within(receipt).getByTestId('ask-user-receipt-q-1')).toHaveTextContent('另跑冒烟');
    expect(within(receipt).getByTestId('ask-user-receipt-q-2')).toHaveTextContent('（已跳过）');

    rerender(<AskUserCard payload={resolved({ resolvedBy: 'timeout', answers })} askerHandle="主控" />);
    expect(screen.getByTestId('ask-user-receipt')).toHaveTextContent(/已超时按推荐自动执行\s*·\s*华东/);
    rerender(<AskUserCard payload={resolved({ resolvedBy: 'lead', answers })} askerHandle="内核开发" />);
    expect(screen.getByTestId('ask-user-receipt')).toHaveTextContent('主控已回答 @内核开发');
    rerender(<AskUserCard payload={resolved({ resolvedBy: 'cancelled', answer: '用户关闭了提问，任务已暂停' })} askerHandle="主控" />);
    expect(screen.getByTestId('ask-user-receipt')).toHaveTextContent('已取消提问并暂停任务');
    expect(screen.getByTestId('ask-user-receipt')).not.toHaveTextContent('（已跳过）');
  });

  it('keeps rendering historical single-question payloads without structured answers', async () => {
    const user = userEvent.setup();
    const legacy = parseGatePayload({ type: 'ask_user', status: 'resolved', question: '发布目标？', options: ['测试环境', '本地'], answer: '本地', selectedOption: '本地', seatHandle: '主理' }) as AskUserGatePayload;
    render(<AskUserCard payload={legacy} />);
    const receipt = screen.getByTestId('ask-user-receipt');
    expect(receipt).toHaveTextContent('已回答 @主理');
    expect(receipt).toHaveTextContent('本地');
    await user.click(within(receipt).getByRole('button'));
    expect(within(receipt).getByTestId('ask-user-receipt-q-0')).toHaveTextContent('发布目标？');
  });

  it('uses the original legacy answer text as the summary instead of repeating the option', () => {
    const legacy = parseGatePayload({ type: 'ask_user', status: 'resolved', question: '发布目标？', options: ['测试环境', '本地'], answer: '本地\n补充说明：带日志', selectedOption: '本地' }) as AskUserGatePayload;
    render(<AskUserCard payload={legacy} askerHandle="主理" />);
    const label = within(screen.getByTestId('ask-user-receipt')).getByRole('button');
    expect(label.textContent).toMatch(/已回答 @主理\s*·\s*本地 补充说明：带日志$/);
    expect(label.textContent?.match(/本地/g)).toHaveLength(1);
  });
});
