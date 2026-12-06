import { SUBSCRIPTION_TIERS, type BackendKind, type BackendModelList, type HiringModelSettings, type SubscriptionTier, type SubscriptionTierSettings } from '@swarmide/shared';
import type { Store } from '../db/store';

export const HIRING_MODELS_KEY = 'hiring_models_v1';
const ALL_BACKENDS: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];

export function normalizeHiringModelSettings(input: unknown): HiringModelSettings {
  const rawDisabled = input && typeof input === 'object' && 'disabled' in input
    ? (input as { disabled?: unknown }).disabled
    : undefined;
  const disabled: Partial<Record<BackendKind, string[]>> = {};
  if (rawDisabled && typeof rawDisabled === 'object') {
    for (const backend of ALL_BACKENDS) {
      const list = (rawDisabled as Record<string, unknown>)[backend];
      if (!Array.isArray(list)) continue;
      const unique = Array.from(new Set(
        list
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
      ));
      if (unique.length > 0) disabled[backend] = unique;
    }
  }
  return { disabled };
}

export function readStoredHiringModelSettings(store: Store): HiringModelSettings {
  try {
    const raw = store.getMeta(HIRING_MODELS_KEY);
    if (!raw) return { disabled: {} };
    return normalizeHiringModelSettings(JSON.parse(raw));
  } catch {
    return { disabled: {} };
  }
}

export function writeStoredHiringModelSettings(store: Store, settings: HiringModelSettings): HiringModelSettings {
  const normalized = normalizeHiringModelSettings(settings);
  store.setMeta(HIRING_MODELS_KEY, JSON.stringify(normalized));
  return normalized;
}

export function isHiringModelDisabled(settings: HiringModelSettings, backend: BackendKind, modelId: string): boolean {
  const list = settings.disabled[backend];
  return Array.isArray(list) && list.includes(modelId);
}

export function filterHiringModels<T extends { modelId: string }>(
  settings: HiringModelSettings,
  backend: BackendKind,
  models: readonly T[],
): T[] {
  const disabled = settings.disabled[backend];
  if (!disabled || disabled.length === 0) return [...models];
  const disabledSet = new Set(disabled);
  return models.filter((m) => !disabledSet.has(m.modelId));
}

export function formatHiringModelDisabledError(
  backend: BackendKind,
  modelId: string,
  modelLists?: readonly BackendModelList[],
  settings?: HiringModelSettings,
): string {
  const prefix = `模型 ${backend}/${modelId}：该模型未在设置中勾选为招聘可用`;
  if (!modelLists) {
    return `${prefix}。请调用 check_resources 查看当前可用模型。`;
  }
  const effectiveSettings = settings ?? { disabled: {} };
  const availableParts: string[] = [];
  for (const list of modelLists) {
    const enabled = filterHiringModels(effectiveSettings, list.backend, list.models).map((m) => m.modelId);
    if (enabled.length > 0) {
      availableParts.push(`${list.backend}: ${enabled.join(', ')}`);
    }
  }
  if (availableParts.length === 0) {
    return `${prefix}。当前没有可用的招聘模型，请用户在设置中勾选至少一个模型。`;
  }
  return `${prefix}。当前可用模型：${availableParts.join('；')}。`;
}

export const SUBSCRIPTION_TIERS_KEY = 'subscription_tiers_v1';

export function normalizeSubscriptionTierSettings(input: unknown): SubscriptionTierSettings {
  const raw = input && typeof input === 'object' ? (input as { tiers?: unknown }).tiers : undefined;
  const tiers: Record<string, SubscriptionTier> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k.trim() && (SUBSCRIPTION_TIERS as readonly unknown[]).includes(v)) tiers[k] = v as SubscriptionTier;
    }
  }
  return { tiers };
}

export function readStoredSubscriptionTiers(store: Store): SubscriptionTierSettings {
  try {
    const raw = store.getMeta(SUBSCRIPTION_TIERS_KEY);
    return normalizeSubscriptionTierSettings(raw ? JSON.parse(raw) : null);
  } catch {
    return { tiers: {} };
  }
}

export function writeStoredSubscriptionTiers(store: Store, settings: SubscriptionTierSettings): SubscriptionTierSettings {
  const normalized = normalizeSubscriptionTierSettings(settings);
  store.setMeta(SUBSCRIPTION_TIERS_KEY, JSON.stringify(normalized));
  return normalized;
}
