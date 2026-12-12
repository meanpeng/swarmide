import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HiringModelSettings, SubscriptionTierSettings } from '@swarmide/shared';
import { createKernelTestHarness, wrapKernelClient } from '../test/kernelTestHarness';
import { SettingsView } from './SettingsView';
import { renderWithSwarm } from '../test/componentTestHelpers';

const model = (modelId: string, label: string) => ({ modelId, label, efforts: [], isDefault: false });

function setup(initial: HiringModelSettings = { disabled: {} }) {
  const h = createKernelTestHarness();
  let stored = initial;
  const sets: HiringModelSettings[] = [];
  const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
    if (m === 'hiringModels/get') return stored as never;
    if (m === 'hiringModels/set') {
      stored = params as HiringModelSettings;
      sets.push(stored);
      return stored as never;
    }
    if (m === 'models/list') {
      return [
        { backend: 'claude-code', models: [model('opus', 'Opus'), model('sonnet', 'Sonnet')], fetchedAt: 1, error: null },
        { backend: 'codex', models: [model('gpt-x', 'GPT X')], fetchedAt: 1, error: null },
        { backend: 'antigravity', models: [], fetchedAt: 1, error: null },
      ] as never;
    }
    return fb();
  });
  renderWithSwarm(client, <SettingsView />);
  return { sets };
}

describe('SettingsView multi-level layout', () => {
  it('switches categories from the left nav and keeps every old section reachable', async () => {
    setup();
    const user = userEvent.setup();
    expect(await screen.findByTestId('settings-quota-section')).toBeInTheDocument();
    for (const [navId, targetId] of [
      ['settings-nav-permissions', 'permission-noise-settings'],
      ['settings-nav-notifications', 'settings-notifications'],
      ['settings-nav-keybindings', 'settings-keybindings'],
      ['settings-nav-diagnostics', 'settings-diagnostics-content'],
    ] as const) {
      await user.click(screen.getByTestId(navId));
      expect(await screen.findByTestId(targetId)).toBeInTheDocument();
      if (navId === 'settings-nav-permissions') expect(screen.queryByTestId('settings-quota-section')).not.toBeInTheDocument();
    }
  });

  it('NotificationSettings toggles preferences and sends test notification', async () => {
    setup();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('settings-nav-notifications'));
    expect(await screen.findByTestId('settings-notifications')).toBeInTheDocument();
    const master = screen.getByTestId('notification-master-switch');
    expect(master).toBeChecked();
    await user.click(master);
    expect(master).not.toBeChecked();
    await user.click(master);
    expect(master).toBeChecked();
    await user.click(screen.getByTestId('notification-test-btn'));
    expect(await screen.findByTestId('notification-test-feedback')).toBeInTheDocument();
  });

  it('search filters categories by item title', async () => {
    setup();
    const user = userEvent.setup();
    await user.type(screen.getByTestId('settings-search'), '沙箱');
    expect(screen.queryByTestId('settings-nav-quota')).not.toBeInTheDocument();
    expect(screen.getByTestId('settings-nav-permissions')).toBeInTheDocument();
    expect(await screen.findByTestId('permission-noise-settings')).toBeInTheDocument();
    await user.clear(screen.getByTestId('settings-search'));
    await user.type(screen.getByTestId('settings-search'), 'zzzz');
    expect(screen.getByTestId('settings-search-empty')).toBeInTheDocument();
  });
});

describe('HiringModelsSettings', () => {
  it('lists models per backend, all checked by default, and persists unchecked ids as a blacklist', async () => {
    const { sets } = setup();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('settings-nav-models'));
    const opus = await screen.findByTestId('hiring-model-claude-code-opus');
    expect(opus).toBeChecked();
    expect(screen.getByTestId('hiring-model-claude-code-sonnet')).toBeChecked();
    expect(screen.getByTestId('hiring-group-antigravity')).toBeInTheDocument();
    await user.click(opus);
    await waitFor(() => expect(sets.at(-1)).toEqual({ disabled: { 'claude-code': ['opus'] } }));
    await waitFor(() => expect(screen.getByTestId('hiring-model-claude-code-opus')).not.toBeChecked());
    await user.click(screen.getByTestId('hiring-none-codex'));
    await waitFor(() => expect(sets.at(-1)).toEqual({ disabled: { 'claude-code': ['opus'], codex: ['gpt-x'] } }));
    await user.click(screen.getByTestId('hiring-all-claude-code'));
    await waitFor(() => expect(sets.at(-1)).toEqual({ disabled: { codex: ['gpt-x'] } }));
  });

  it('reflects stored blacklist and keeps unknown ids when toggling others', async () => {
    const { sets } = setup({ disabled: { 'claude-code': ['sonnet', 'retired-model'] } });
    const user = userEvent.setup();
    await user.click(screen.getByTestId('settings-nav-models'));
    await waitFor(() => expect(screen.getByTestId('hiring-model-claude-code-sonnet')).not.toBeChecked());
    expect(screen.getByTestId('hiring-model-claude-code-opus')).toBeChecked();
    await user.click(screen.getByTestId('hiring-model-claude-code-sonnet'));
    await waitFor(() => expect(sets.at(-1)).toEqual({ disabled: { 'claude-code': ['retired-model'] } }));
  });
});

describe('HiringModelsSettings with the real kernel dispatcher', () => {
  it('a toggle is saved through hiringModels/set and read back after remount', async () => {
    const h = createKernelTestHarness();
    const user = userEvent.setup();
    const first = renderWithSwarm(h.client, <SettingsView />);
    await user.click(screen.getByTestId('settings-nav-models'));
    const group = await screen.findByTestId('hiring-group-claude-code');
    const sw = await waitFor(() => {
      const el = group.querySelector<HTMLElement>('[data-testid^="hiring-model-claude-code-"]');
      if (!el) throw new Error('no models yet');
      return el;
    });
    const testId = sw.getAttribute('data-testid')!;
    const modelId = testId.replace('hiring-model-claude-code-', '');
    await user.click(sw);
    await waitFor(() => expect(screen.getByTestId(testId)).not.toBeChecked());
    await expect(h.client.call('hiringModels/get', {})).resolves.toEqual({ disabled: { 'claude-code': [modelId] } });
    first.unmount();
    renderWithSwarm(h.client, <SettingsView />);
    await user.click(screen.getByTestId('settings-nav-models'));
    await waitFor(() => expect(screen.getByTestId(testId)).not.toBeChecked());
  });
});

describe('subscription tier dropdown', () => {
  it('saves the chosen tier through subscriptionTiers/set and shows it after remount', async () => {
    const h = createKernelTestHarness();
    let stored: SubscriptionTierSettings = { tiers: {} };
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'subscriptionTiers/get') return stored as never;
      if (m === 'subscriptionTiers/set') {
        stored = params as SubscriptionTierSettings;
        return stored as never;
      }
      return fb();
    });
    const first = renderWithSwarm(client, <SettingsView />);
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByTestId('tier-select-claude-code'), '5X');
    await waitFor(() => expect(stored).toEqual({ tiers: { 'claude-code': '5X' } }));
    first.unmount();
    renderWithSwarm(client, <SettingsView />);
    await waitFor(() => expect(screen.getByTestId('tier-select-claude-code')).toHaveValue('5X'));
  });
});

describe('ConcurrencySettings with the real kernel dispatcher', () => {
  it('updates per-backend and global concurrency, auto-bumps global when needed, persists across remount, and resets to defaults', async () => {
    const h = createKernelTestHarness();
    const user = userEvent.setup();
    const first = renderWithSwarm(h.client, <SettingsView />);
    await user.click(screen.getByTestId('settings-nav-concurrency'));
    expect(await screen.findByTestId('settings-concurrency')).toBeInTheDocument();
    // kernelTestHarness initializes orchestrator with maxGlobal=8, maxPerBackend=4
    await waitFor(() => expect(screen.getByTestId('concurrency-per-backend-input')).toHaveValue(4));
    expect(screen.getByTestId('concurrency-global-input')).toHaveValue(8);

    // Lower global to 4, then increment per-backend to 5 -> global auto-bumps to 5
    const globalInput = screen.getByTestId('concurrency-global-input');
    await user.clear(globalInput);
    await user.type(globalInput, '4');
    await user.tab();
    await waitFor(() => expect(screen.getByTestId('concurrency-global-input')).toHaveValue(4));

    await user.click(screen.getByTestId('concurrency-per-backend-inc'));
    await waitFor(() => expect(screen.getByTestId('concurrency-per-backend-input')).toHaveValue(5));
    await waitFor(() => expect(screen.getByTestId('concurrency-global-input')).toHaveValue(5));
    await expect(h.client.call('concurrencySettings/get', {})).resolves.toEqual({ maxGlobalConcurrent: 5, maxPerBackendConcurrent: 5 });

    // Remount reads back persisted values
    first.unmount();
    renderWithSwarm(h.client, <SettingsView />);
    await user.click(screen.getByTestId('settings-nav-concurrency'));
    await waitFor(() => expect(screen.getByTestId('concurrency-per-backend-input')).toHaveValue(5));
    expect(screen.getByTestId('concurrency-global-input')).toHaveValue(5);

    // Reset restores defaults (4 global / 3 per-backend)
    await user.click(screen.getByTestId('concurrency-reset'));
    await waitFor(() => expect(screen.getByTestId('concurrency-per-backend-input')).toHaveValue(3));
    await waitFor(() => expect(screen.getByTestId('concurrency-global-input')).toHaveValue(4));
  });
});
