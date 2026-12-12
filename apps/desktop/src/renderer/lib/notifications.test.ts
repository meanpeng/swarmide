import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  getNotificationSettings,
  resetNotificationSettings,
  sendTestNotification,
  shouldDeliverNotification,
  updateNotificationSettings,
} from './notifications';

describe('notification preferences', () => {
  afterEach(() => {
    resetNotificationSettings();
    delete window.swarmDesktop;
  });

  it('defaults to enabled, background delivery, non-silent, and all event categories on', () => {
    expect(getNotificationSettings()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
  });

  it('persists partial updates and restores defaults on reset', () => {
    updateNotificationSettings({ delivery: 'unfocused', silent: true, events: { turnEnded: false } });
    expect(getNotificationSettings()).toEqual({
      enabled: true,
      delivery: 'unfocused',
      silent: true,
      events: {
        questionsAndDecisions: true,
        approvals: true,
        mergeConfirmation: true,
        turnEnded: false,
      },
    });

    resetNotificationSettings();
    expect(getNotificationSettings()).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
  });

  it('evaluates delivery rules across background, unfocused, always, and category toggles', () => {
    const base = DEFAULT_NOTIFICATION_SETTINGS;
    // background mode: suppress only when window is focused AND user is viewing the same task
    expect(shouldDeliverNotification(base, 'turnEnded', { windowFocused: true, isActiveTaskVisible: true })).toBe(false);
    expect(shouldDeliverNotification(base, 'turnEnded', { windowFocused: true, isActiveTaskVisible: false })).toBe(true);
    expect(shouldDeliverNotification(base, 'turnEnded', { windowFocused: false, isActiveTaskVisible: true })).toBe(true);

    // unfocused mode: suppress whenever window is focused, even for background tasks
    const unfocused = { ...base, delivery: 'unfocused' as const };
    expect(shouldDeliverNotification(unfocused, 'approvals', { windowFocused: true, isActiveTaskVisible: false })).toBe(false);
    expect(shouldDeliverNotification(unfocused, 'approvals', { windowFocused: false, isActiveTaskVisible: true })).toBe(true);

    // always mode: notify even when focused on active task
    const always = { ...base, delivery: 'always' as const };
    expect(shouldDeliverNotification(always, 'mergeConfirmation', { windowFocused: true, isActiveTaskVisible: true })).toBe(true);

    // master & category toggles
    expect(
      shouldDeliverNotification({ ...always, enabled: false }, 'approvals', { windowFocused: false, isActiveTaskVisible: false }),
    ).toBe(false);
    expect(
      shouldDeliverNotification({ ...always, events: { ...always.events, approvals: false } }, 'approvals', {
        windowFocused: false,
        isActiveTaskVisible: false,
      }),
    ).toBe(false);
  });

  it('dispatches test notification through window.swarmDesktop.notify with silent setting', async () => {
    const notify = vi.fn().mockResolvedValue(true);
    window.swarmDesktop = { notify } as unknown as typeof window.swarmDesktop;
    updateNotificationSettings({ silent: true });

    await expect(sendTestNotification()).resolves.toBe(true);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Tutti 系统通知测试',
        silent: true,
      }),
    );

    notify.mockResolvedValueOnce(false);
    await expect(sendTestNotification()).resolves.toBe(false);
  });
});
