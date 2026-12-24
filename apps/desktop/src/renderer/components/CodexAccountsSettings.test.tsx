import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, CodexAccountsView, CodexAccountView, CommandName, QuotaSnapshot } from '@swarmide/shared';
import { renderWithSwarm } from '../test/componentTestHelpers';
import { createKernelTestHarness, wrapKernelClient } from '../test/kernelTestHarness';
import { QuotaCards } from './QuotaCards';
import { SettingsView } from './SettingsView';
import { TIMELINE_RENDERERS } from './timeline/eventRenderers';

const pool = (group: string, used: number, current = false): QuotaSnapshot => ({
  backend: 'codex',
  group,
  plan: 'plus',
  current,
  windows: [
    {
      name: 'primary',
      windowMinutes: 300,
      usedFraction: used,
      resetsAt: Date.now() + 3_600_000,
      status: used >= 1 ? 'exhausted' : 'allowed',
    },
    { name: 'secondary', windowMinutes: 10080, usedFraction: 0.05, resetsAt: Date.now() + 86_400_000, status: 'allowed' },
  ],
  provenance: 'reported',
  fetchedAt: Date.now(),
});
const account = (number: number, over: Partial<CodexAccountView> = {}): CodexAccountView => ({
  id: number === 1 ? 'local' : `ca_${number}`,
  number,
  email: `u${number}@example.com`,
  plan: 'plus',
  enabled: true,
  current: number === 1,
  needsLogin: false,
  spentUntil: null,
  quota: pool(`账号 ${number} · Plus`, number === 1 ? 1 : 0.2),
  ...over,
});

function setup(initial: Partial<CodexAccountsView> = {}) {
  let view: CodexAccountsView = {
    supported: true,
    autoSwitch: true,
    accounts: [account(1), account(2), account(3, { needsLogin: true })],
    login: null,
    loginResult: null,
    ...initial,
  };
  const h = createKernelTestHarness();
  const { client, emit, calls } = wrapKernelClient(h.client, async (method, _params, fallback) => {
    if (method === 'codexAccounts/login') {
      view = { ...view, login: { accountId: null, expiresAt: Date.now() + 600_000 } };
      return { authUrl: 'https://auth.openai.com/x' } as never;
    }
    if (method === 'codexAccounts/cancelLogin') view = { ...view, login: null, loginResult: { ok: false, message: '登录已取消' } };
    return method.startsWith('codexAccounts/') ? (view as never) : fallback();
  });
  renderWithSwarm(client, <SettingsView />);
  const sent = (method: CommandName) => calls.filter((c) => c.method === method).map((c) => c.params);
  const push = (next: Partial<CodexAccountsView>) => {
    view = { ...view, ...next };
    emit('codexAccounts/updated', {});
  };
  return { sent, push };
}
const row = (n: number) => screen.findByTestId(`codex-account-${n}`);

describe('Codex accounts in settings', () => {
  beforeEach(() => {
    window.open = vi.fn();
  });

  it('lists each account with its state and usage', async () => {
    setup({ accounts: [account(1), account(2), account(3, { needsLogin: true }), account(4, { enabled: false, quota: null })] });
    const first = within(await row(1));
    expect(first.getByText(/本机登录/)).toBeInTheDocument();
    expect(first.getByText('当前')).toBeInTheDocument();
    expect(first.getByText('u1@example.com')).toBeInTheDocument();
    expect(first.getByText(/5 小时窗口 剩余 0%/)).toBeInTheDocument();
    expect(first.getByText(/7 天窗口 剩余 95%/)).toBeInTheDocument();
    expect(first.queryByLabelText('移除账号 1')).not.toBeInTheDocument();
    expect(within(await row(3)).getByText('需重新登录')).toBeInTheDocument();
    expect(within(await row(3)).queryByText('设为当前')).not.toBeInTheDocument();
    expect(within(await row(4)).getByText('已停用')).toBeInTheDocument();
  });

  it('orders, enables, chooses and removes accounts; removal asks first', async () => {
    const { sent } = setup();
    const user = userEvent.setup();
    const second = within(await row(2));
    await user.click(second.getByLabelText('上移账号 2'));
    await waitFor(() => expect(sent('codexAccounts/update')).toEqual([{ accountId: 'ca_2', move: 'up' }]));
    await user.click(second.getByLabelText('启用账号 2'));
    await waitFor(() => expect(sent('codexAccounts/update').at(-1)).toEqual({ accountId: 'ca_2', enabled: false }));
    await user.click(second.getByText('设为当前'));
    await waitFor(() => expect(sent('codexAccounts/setCurrent')).toEqual([{ accountId: 'ca_2' }]));
    await user.click(screen.getByTestId('codex-auto-switch'));
    await waitFor(() => expect(sent('codexAccounts/setAutoSwitch')).toEqual([{ enabled: false }]));

    await user.click(second.getByLabelText('移除账号 2'));
    expect(sent('codexAccounts/remove')).toEqual([]);
    await user.click(await screen.findByTestId('codex-account-remove-confirm'));
    await waitFor(() => expect(sent('codexAccounts/remove')).toEqual([{ accountId: 'ca_2' }]));
  });

  it('opens the sign-in page, can cancel, and shows the outcome', async () => {
    const { sent, push } = setup();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('codex-account-add'));
    await waitFor(() => expect(window.open).toHaveBeenCalledWith('https://auth.openai.com/x', '_blank', 'noreferrer'));
    push({});
    const waiting = within(await screen.findByTestId('codex-login-waiting'));
    expect(screen.getByTestId('codex-account-add')).toBeDisabled();
    await user.click(waiting.getByText('取消登录'));
    expect(await screen.findByTestId('codex-login-result')).toHaveTextContent('登录已取消');

    await user.click(within(await row(3)).getByText('重新登录'));
    await waitFor(() => expect(sent('codexAccounts/login')).toEqual([{}, { accountId: 'ca_3' }]));
    push({ login: null, loginResult: { ok: true, message: '账号 3 已重新登录' }, accounts: [account(1), account(2), account(3)] });
    expect(await screen.findByTestId('codex-login-result')).toHaveTextContent('账号 3 已重新登录');
    expect(within(await row(3)).queryByText('需重新登录')).not.toBeInTheDocument();
  });

  it('is absent when the engine cannot manage accounts', async () => {
    renderWithSwarm(createKernelTestHarness().client, <SettingsView />);
    expect(await screen.findByTestId('settings-quota-section')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-codex-accounts')).not.toBeInTheDocument();
  });
});

describe('accounts elsewhere', () => {
  it('the quota card marks the account in use', () => {
    render(<QuotaCards quotas={[pool('账号 1 · Plus', 1), pool('账号 2 · Plus', 0.2, true)]} />);
    expect(screen.getAllByText('当前')).toHaveLength(1);
  });

  it('a switch is one process row with the kernel text', () => {
    const body = 'Codex 账号 1 额度用完，已换到账号 2，继续 @dev';
    const ev = {
      seq: 9,
      taskId: 't',
      kind: 'system',
      from: { kind: 'kernel' },
      to: [],
      refs: [],
      body,
      payload: {
        type: 'account_switched',
        backend: 'codex',
        fromAccount: 1,
        toAccount: 2,
        seatIds: [],
        anchor: { task: true },
        links: {},
        severity: 'info',
      },
      createdAt: 1,
    } as unknown as BoardEvent;
    render(<>{TIMELINE_RENDERERS['system:account_switched']({ ev, isHighlighted: false, inFold: false, ctx: {} as never })}</>);
    expect(screen.getByTestId('swarm-markdown')).toHaveTextContent(body);
  });
});
