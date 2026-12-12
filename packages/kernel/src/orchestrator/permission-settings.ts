import type { AiAutoApprovalSettings, BackendKind } from '@swarmide/shared';
import type { Store } from '../db/store';
import { ALL_BACKENDS, readJsonMeta } from './context';

export const PERMISSION_SETTINGS_KEY = 'permission_settings_v1';
const DEFAULT_AI_APPROVAL_THRESHOLD = 0.85;

export interface StoredAiAutoApproval {
  enabled: boolean;
  threshold: number;
  apiKey: string | null;
}
export interface StoredPermissionSettings {
  sandboxFallback: Partial<Record<BackendKind, boolean>>;
  projectScripts: boolean;
  aiAutoApproval: StoredAiAutoApproval;
}
export interface ResolvedAiAutoApproval extends AiAutoApprovalSettings {
  apiKey: string | null;
}

export const clampAiThreshold = (v: unknown, fallback = DEFAULT_AI_APPROVAL_THRESHOLD): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(0.99, Math.max(0.5, v)) * 100) / 100 : fallback;

const maskApiKey = (key: string): string => {
  const t = key.trim();
  return t.length <= 10 ? '••••••' : `${t.slice(0, 10)}…${t.slice(-5)}`;
};

const nonEmptyTrim = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

export function readStoredPermissionSettings(store: Store): StoredPermissionSettings {
  const stored = readJsonMeta<Partial<StoredPermissionSettings>>(store, PERMISSION_SETTINGS_KEY, {});
  const sandboxFallback: Partial<Record<BackendKind, boolean>> = {};
  for (const b of ALL_BACKENDS) sandboxFallback[b] = typeof stored.sandboxFallback?.[b] === 'boolean' ? stored.sandboxFallback[b] : true;
  const rawAi = stored.aiAutoApproval;
  return {
    sandboxFallback,
    projectScripts: typeof stored.projectScripts === 'boolean' ? stored.projectScripts : true,
    aiAutoApproval: {
      enabled: rawAi?.enabled === true,
      threshold: clampAiThreshold(rawAi?.threshold),
      apiKey: nonEmptyTrim(rawAi?.apiKey),
    },
  };
}

export function resolveAiAutoApproval(stored: StoredAiAutoApproval, env: NodeJS.ProcessEnv = process.env): ResolvedAiAutoApproval {
  const envKey = nonEmptyTrim(env.TYPESAFE_API_KEY);
  const apiKey = stored.apiKey ?? envKey;
  return {
    enabled: stored.enabled,
    threshold: stored.threshold,
    apiKey,
    hasApiKey: apiKey !== null,
    apiKeyHint: apiKey ? maskApiKey(apiKey) : null,
    apiKeySource: stored.apiKey ? 'stored' : envKey ? 'env' : 'none',
  };
}

export const toPublicAiAutoApproval = ({
  enabled,
  threshold,
  hasApiKey,
  apiKeyHint,
  apiKeySource,
}: ResolvedAiAutoApproval): AiAutoApprovalSettings => ({ enabled, threshold, hasApiKey, apiKeyHint, apiKeySource });
