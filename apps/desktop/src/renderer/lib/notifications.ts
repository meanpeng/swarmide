/**
 * System notification preferences & delivery helper.
 * Persists in localStorage (like theme and keybindings) and dispatches through Electron's
 * `window.swarmDesktop.notify` (with click-to-focus/navigate support).
 */
import { useSyncExternalStore } from 'react';
import type { DesktopNotificationOptions } from '@shared-desktop/desktopApi';
import { safeLocalStorage } from './utils';

export type NotificationDeliveryMode = 'background' | 'unfocused' | 'always';
export type NotificationEventCategory = 'questionsAndDecisions' | 'approvals' | 'mergeConfirmation' | 'turnEnded';

export interface NotificationSettings {
  enabled: boolean;
  delivery: NotificationDeliveryMode;
  silent: boolean;
  events: Record<NotificationEventCategory, boolean>;
}

export const NOTIFICATION_DELIVERY_OPTIONS: readonly { value: NotificationDeliveryMode; label: string }[] = [
  { value: 'background', label: '后台或未聚焦时' },
  { value: 'unfocused', label: '仅窗口未聚焦时' },
  { value: 'always', label: '始终通知' },
];

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  delivery: 'background',
  silent: false,
  events: {
    questionsAndDecisions: true,
    approvals: true,
    mergeConfirmation: true,
    turnEnded: true,
  },
};

const STORAGE_KEY = 'swarmide.notifications.v1';
const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined;
let cachedSettings: NotificationSettings = DEFAULT_NOTIFICATION_SETTINGS;

const isDeliveryMode = (v: unknown): v is NotificationDeliveryMode => v === 'background' || v === 'unfocused' || v === 'always';

function normalizeSettings(raw: unknown): NotificationSettings {
  if (!raw || typeof raw !== 'object') return DEFAULT_NOTIFICATION_SETTINGS;
  const obj = raw as Record<string, unknown>;
  const ev = obj.events && typeof obj.events === 'object' ? (obj.events as Record<string, unknown>) : {};
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_NOTIFICATION_SETTINGS.enabled,
    delivery: isDeliveryMode(obj.delivery) ? obj.delivery : DEFAULT_NOTIFICATION_SETTINGS.delivery,
    silent: typeof obj.silent === 'boolean' ? obj.silent : DEFAULT_NOTIFICATION_SETTINGS.silent,
    events: {
      questionsAndDecisions: typeof ev.questionsAndDecisions === 'boolean' ? ev.questionsAndDecisions : true,
      approvals: typeof ev.approvals === 'boolean' ? ev.approvals : true,
      mergeConfirmation: typeof ev.mergeConfirmation === 'boolean' ? ev.mergeConfirmation : true,
      turnEnded: typeof ev.turnEnded === 'boolean' ? ev.turnEnded : true,
    },
  };
}

export function getNotificationSettings(): NotificationSettings {
  const raw = safeLocalStorage()?.getItem(STORAGE_KEY) ?? null;
  if (raw === cachedRaw) return cachedSettings;
  cachedRaw = raw;
  if (!raw) {
    cachedSettings = DEFAULT_NOTIFICATION_SETTINGS;
    return cachedSettings;
  }
  try {
    cachedSettings = normalizeSettings(JSON.parse(raw));
  } catch {
    cachedSettings = DEFAULT_NOTIFICATION_SETTINGS;
  }
  return cachedSettings;
}

export function updateNotificationSettings(
  patch: Partial<Omit<NotificationSettings, 'events'>> & { events?: Partial<NotificationSettings['events']> },
): NotificationSettings {
  const cur = getNotificationSettings();
  const next: NotificationSettings = {
    enabled: patch.enabled ?? cur.enabled,
    delivery: patch.delivery ?? cur.delivery,
    silent: patch.silent ?? cur.silent,
    events: {
      ...cur.events,
      ...(patch.events ?? {}),
    },
  };
  const serialized = JSON.stringify(next);
  try {
    safeLocalStorage()?.setItem(STORAGE_KEY, serialized);
  } catch {
    /* ignore storage quota error */
  }
  cachedRaw = serialized;
  cachedSettings = next;
  listeners.forEach((l) => l());
  return next;
}

export function resetNotificationSettings(): NotificationSettings {
  try {
    safeLocalStorage()?.removeItem(STORAGE_KEY);
  } catch {
    /* ignore storage error */
  }
  cachedRaw = null;
  cachedSettings = DEFAULT_NOTIFICATION_SETTINGS;
  listeners.forEach((l) => l());
  return cachedSettings;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useNotificationSettings(): NotificationSettings {
  return useSyncExternalStore(subscribe, getNotificationSettings, () => DEFAULT_NOTIFICATION_SETTINGS);
}

export function shouldDeliverNotification(
  settings: NotificationSettings,
  category: NotificationEventCategory,
  context: { windowFocused: boolean; isActiveTaskVisible: boolean },
): boolean {
  if (!settings.enabled || !settings.events[category]) return false;
  switch (settings.delivery) {
    case 'always':
      return true;
    case 'unfocused':
      return !context.windowFocused;
    case 'background':
      return !context.windowFocused || !context.isActiveTaskVisible;
  }
}

export function isWindowFocused(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.visibilityState === 'hidden') return false;
  return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
}

export async function dispatchSystemNotification(opts: DesktopNotificationOptions): Promise<boolean> {
  const desktop = typeof window !== 'undefined' ? window.swarmDesktop : undefined;
  if (desktop?.notify) {
    try {
      const res = await desktop.notify(opts);
      return res !== false;
    } catch {
      return false;
    }
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    new Notification(opts.title, { body: opts.body, silent: opts.silent });
    return true;
  }
  return false;
}

export function sendTestNotification(): Promise<boolean> {
  const settings = getNotificationSettings();
  const body = settings.enabled
    ? '通知已开启，提问、审批、合入确认和回合结束时会提醒你。'
    : '这是测试通知；开启「启用系统通知」后，提问、审批、合入确认和回合结束时会提醒你。';
  return dispatchSystemNotification({
    title: 'Tutti 系统通知测试',
    body,
    silent: settings.silent,
  });
}
