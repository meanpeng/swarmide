import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { QuotaSnapshot } from '@swarmide/shared';
import { QuotaCards } from './QuotaCards';
import { backendHasQuota } from './cards/QuotaBlockedCard';
import { upsertQuotaSnapshot } from '../store/taskState';

const win = (name: string, used: number, status: QuotaSnapshot['windows'][number]['status'] = 'allowed') => ({
  name,
  windowMinutes: 300,
  usedFraction: used,
  resetsAt: null,
  status,
});
const snap = (
  backend: QuotaSnapshot['backend'],
  group: string | null,
  used: number,
  status: QuotaSnapshot['windows'][number]['status'] = 'allowed',
): QuotaSnapshot => ({
  backend,
  group,
  plan: backend === 'codex' ? 'Plus' : null,
  provenance: 'reported',
  fetchedAt: 0,
  windows: [win(`${group ?? 'default'}-5h`, used, status)],
});

describe('QuotaCards', () => {
  it('always renders exactly one card per backend; agy model groups stay inside the Antigravity card', () => {
    // Real-world shape: Claude Code has not pushed yet, agy returns two model groups.
    render(
      <QuotaCards
        quotas={[snap('codex', null, 0.3), snap('antigravity', 'Gemini Models', 0.1), snap('antigravity', 'Claude and GPT models', 0.4)]}
      />,
    );

    const cards = screen.getAllByTestId(/^quota-card-/);
    expect(cards.map((c) => c.dataset.testid)).toEqual(['quota-card-codex', 'quota-card-antigravity', 'quota-card-claude-code']);

    const agy = screen.getByTestId('quota-card-antigravity');
    expect(within(agy).getByText('Gemini Models')).toBeInTheDocument();
    expect(within(agy).getByText('Claude and GPT models')).toBeInTheDocument();

    expect(within(screen.getByTestId('quota-card-claude-code')).getByText(/首轮对话后由 CLI 推送/)).toBeInTheDocument();
  });

  it('dates a snapshot that has not refreshed recently, and only that one', () => {
    const old = { ...snap('codex', null, 0.3), fetchedAt: Date.now() - 60 * 60_000 };
    const fresh = { ...snap('claude-code', null, 0.3), fetchedAt: Date.now() };
    render(<QuotaCards quotas={[old, fresh]} />);
    expect(within(screen.getByTestId('quota-card-codex')).getByText(/^数据截至 /)).toBeInTheDocument();
    expect(within(screen.getByTestId('quota-card-claude-code')).queryByText(/^数据截至 /)).not.toBeInTheDocument();
  });

  it('renders multi-account Codex subscriptions cleanly and evaluates pool availability accurately', () => {
    const acct1 = snap('codex', '账号 1 · Plus', 1, 'exhausted');
    const acct2 = snap('codex', '账号 2 · Plus', 0.2, 'allowed');
    render(<QuotaCards quotas={[acct1, acct2]} />);

    const codex = screen.getByTestId('quota-card-codex');
    expect(within(codex).getByText('2 个订阅账号')).toBeInTheDocument();
    expect(within(codex).getByText('账号 1 · Plus')).toBeInTheDocument();
    expect(within(codex).getByText('账号 2 · Plus')).toBeInTheDocument();

    // 只要池里还有一个可用账号，Codex 就视为仍有额度；全部耗尽才返回 false
    expect(backendHasQuota('codex', [acct1, acct2])).toBe(true);
    expect(backendHasQuota('codex', [acct1, snap('codex', '账号 2 · Plus', 1, 'exhausted')])).toBe(false);

    // 从单账号切换到多账号推送时，自动清除旧的 group=null 幽灵快照
    const merged = upsertQuotaSnapshot([snap('codex', null, 0.5)], acct1);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.group).toBe('账号 1 · Plus');
  });
});
