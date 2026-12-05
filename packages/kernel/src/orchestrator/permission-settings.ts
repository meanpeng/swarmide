import type { AiAutoApprovalSettings, BackendKind } from '@swarmide/shared';
import type { Store } from '../db/store';

export const PERMISSION_SETTINGS_KEY = 'permission_settings_v1';
export const DEFAULT_AI_APPROVAL_THRESHOLD = 0.85;

export interface StoredAiAutoApproval { enabled: boolean; threshold: number; apiKey: string | null; }
export interface StoredPermissionSettings { sandboxFallback: Partial<Record<BackendKind, boolean>>; projectScripts: boolean; aiAutoApproval: StoredAiAutoApproval; }
export interface ResolvedAiAutoApproval extends AiAutoApprovalSettings { apiKey: string | null; }

export function clampAiThreshold(v: unknown, fallback = DEFAULT_AI_APPROVAL_THRESHOLD): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(0.99, Math.max(0.5, v)) * 100) / 100 : fallback;
}

export function maskApiKey(key: string): string {
  const t = key.trim();
  return t.length <= 10 ? '••••••' : `${t.slice(0, 10)}…${t.slice(-5)}`;
}

export function readStoredPermissionSettings(store: Store): StoredPermissionSettings {
  let stored: Partial<StoredPermissionSettings> = {};
  try { const raw = store.getMeta(PERMISSION_SETTINGS_KEY); if (raw) stored = JSON.parse(raw) as Partial<StoredPermissionSettings>; } catch { stored = {}; }
  const sandboxFallback: Partial<Record<BackendKind, boolean>> = {};
  for (const b of ['claude-code', 'codex', 'antigravity'] as const) sandboxFallback[b] = typeof stored.sandboxFallback?.[b] === 'boolean' ? stored.sandboxFallback[b] : true;
  const rawAi = stored.aiAutoApproval;
  const apiKey = typeof rawAi?.apiKey === 'string' && rawAi.apiKey.trim().length > 0 ? rawAi.apiKey.trim() : null;
  return {
    sandboxFallback,
    projectScripts: typeof stored.projectScripts === 'boolean' ? stored.projectScripts : true,
    aiAutoApproval: { enabled: rawAi?.enabled === true, threshold: clampAiThreshold(rawAi?.threshold), apiKey },
  };
}

export function resolveAiAutoApproval(stored: StoredAiAutoApproval, env: NodeJS.ProcessEnv = process.env): ResolvedAiAutoApproval {
  const envKey = typeof env.TYPESAFE_API_KEY === 'string' && env.TYPESAFE_API_KEY.trim().length > 0 ? env.TYPESAFE_API_KEY.trim() : null;
  const apiKey = stored.apiKey ?? envKey;
  return {
    enabled: stored.enabled, threshold: stored.threshold, apiKey, hasApiKey: apiKey !== null,
    apiKeyHint: apiKey ? maskApiKey(apiKey) : null,
    apiKeySource: stored.apiKey ? 'stored' : envKey ? 'env' : 'none',
  };
}

export const toPublicAiAutoApproval = ({ enabled, threshold, hasApiKey, apiKeyHint, apiKeySource }: ResolvedAiAutoApproval): AiAutoApprovalSettings =>
  ({ enabled, threshold, hasApiKey, apiKeyHint, apiKeySource });
