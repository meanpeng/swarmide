import {
  CONCURRENCY_LIMIT_MAX,
  CONCURRENCY_LIMIT_MIN,
  DEFAULT_MAX_GLOBAL_CONCURRENT,
  DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  type ConcurrencySettings,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { OrchestratorContext } from '../context';

export { DEFAULT_MAX_GLOBAL_CONCURRENT, DEFAULT_MAX_PER_BACKEND_CONCURRENT };
export const CONCURRENCY_SETTINGS_KEY = 'concurrency_settings_v1';

export function isValidConcurrencyLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= CONCURRENCY_LIMIT_MIN && value <= CONCURRENCY_LIMIT_MAX;
}

export function readStoredConcurrencySettings(store: OrchestratorContext['store']): Partial<ConcurrencySettings> {
  try {
    const raw = store.getMeta(CONCURRENCY_SETTINGS_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown> | null) : null;
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      ...(isValidConcurrencyLimit(parsed.maxGlobalConcurrent) ? { maxGlobalConcurrent: parsed.maxGlobalConcurrent } : {}),
      ...(isValidConcurrencyLimit(parsed.maxPerBackendConcurrent) ? { maxPerBackendConcurrent: parsed.maxPerBackendConcurrent } : {}),
    };
  } catch { return {}; }
}

export function resolveConcurrencyLimit(
  explicit: number | undefined,
  envName: string,
  fallback: number,
  env: Record<string, string | undefined> = process.env,
): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0) return explicit;
  const raw = env[envName]?.trim();
  if (raw && /^[1-9]\d*$/.test(raw)) {
    const p = Number(raw);
    if (Number.isSafeInteger(p) && p > 0) return p;
  }
  return fallback;
}

export function persistConcurrencySettings(
  store: OrchestratorContext['store'],
  current: ConcurrencySettings,
  patch: Partial<ConcurrencySettings>,
): ConcurrencySettings {
  const nextGlobal = patch.maxGlobalConcurrent ?? current.maxGlobalConcurrent;
  const nextPerBackend = patch.maxPerBackendConcurrent ?? current.maxPerBackendConcurrent;
  if (!isValidConcurrencyLimit(nextGlobal) || !isValidConcurrencyLimit(nextPerBackend)) {
    throw new KernelError('bad_request', `并发上限必须为 ${CONCURRENCY_LIMIT_MIN}–${CONCURRENCY_LIMIT_MAX} 的整数`);
  }
  const next: ConcurrencySettings = { maxGlobalConcurrent: nextGlobal, maxPerBackendConcurrent: nextPerBackend };
  store.setMeta(CONCURRENCY_SETTINGS_KEY, JSON.stringify(next));
  return next;
}
