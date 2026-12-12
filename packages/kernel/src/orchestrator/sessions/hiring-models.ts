import {
  SUBSCRIPTION_TIERS,
  type BackendKind,
  type BackendModelList,
  type HiringModelSettings,
  type SubscriptionTier,
  type SubscriptionTierSettings,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import { ALL_BACKENDS, readJsonMeta, writeJsonMeta } from '../context';

const HIRING_MODELS_KEY = 'hiring_models_v1';
const SUBSCRIPTION_TIERS_KEY = 'subscription_tiers_v1';

function normalizeHiringModelSettings(input: unknown): HiringModelSettings {
  const rawDisabled = input && typeof input === 'object' ? (input as { disabled?: unknown }).disabled : undefined;
  const disabled: Partial<Record<BackendKind, string[]>> = {};
  if (rawDisabled && typeof rawDisabled === 'object') {
    for (const backend of ALL_BACKENDS) {
      const list = (rawDisabled as Record<string, unknown>)[backend];
      if (!Array.isArray(list)) continue;
      const unique = [
        ...new Set(
          list
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      ];
      if (unique.length > 0) disabled[backend] = unique;
    }
  }
  return { disabled };
}

export const readStoredHiringModelSettings = (store: Store): HiringModelSettings =>
  normalizeHiringModelSettings(readJsonMeta<unknown>(store, HIRING_MODELS_KEY, null));

export const writeStoredHiringModelSettings = (store: Store, settings: HiringModelSettings): HiringModelSettings =>
  writeJsonMeta(store, HIRING_MODELS_KEY, normalizeHiringModelSettings(settings));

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
  if (!disabled?.length) return [...models];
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
  if (!modelLists) return `${prefix}。请调用 check_resources 查看当前可用模型。`;
  const effectiveSettings = settings ?? { disabled: {} };
  const availableParts = modelLists
    .map((list) => ({
      backend: list.backend,
      enabled: filterHiringModels(effectiveSettings, list.backend, list.models).map((m) => m.modelId),
    }))
    .filter((entry) => entry.enabled.length > 0)
    .map((entry) => `${entry.backend}: ${entry.enabled.join(', ')}`);
  return availableParts.length === 0
    ? `${prefix}。当前没有可用的招聘模型，请用户在设置中勾选至少一个模型。`
    : `${prefix}。当前可用模型：${availableParts.join('；')}。`;
}

function normalizeSubscriptionTierSettings(input: unknown): SubscriptionTierSettings {
  const raw = input && typeof input === 'object' ? (input as { tiers?: unknown }).tiers : undefined;
  const tiers: Record<string, SubscriptionTier> = {};
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (k.trim() && (SUBSCRIPTION_TIERS as readonly unknown[]).includes(v)) tiers[k] = v as SubscriptionTier;
    }
  }
  return { tiers };
}

export const readStoredSubscriptionTiers = (store: Store): SubscriptionTierSettings =>
  normalizeSubscriptionTierSettings(readJsonMeta<unknown>(store, SUBSCRIPTION_TIERS_KEY, null));

export const writeStoredSubscriptionTiers = (store: Store, settings: SubscriptionTierSettings): SubscriptionTierSettings =>
  writeJsonMeta(store, SUBSCRIPTION_TIERS_KEY, normalizeSubscriptionTierSettings(settings));
