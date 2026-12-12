import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BackendKind, QuotaSnapshot, QuotaWindow } from '@swarmide/shared';
import { num, quotaStatus } from '../metrics/context';
import { clamp01, parseIsoMs } from './types';

export interface MagpieGatewayConfig {
  origin: string;
  quotasUrl: string;
  bearerToken: string;
}
export interface MagpieQuotaResult {
  byBackend: Partial<Record<BackendKind, QuotaSnapshot[]>>;
  gatewayOrigin: string;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseLocalOrigin(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl.trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTS.has(u.hostname) ? u.origin : null;
  } catch {
    return null;
  }
}

/** 从 ~/.codex/config.toml 中解析 Magpie 本地网关地址与凭证（仅显式配置时返回）。 */
export function resolveMagpieGateway(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): MagpieGatewayConfig | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {
    return null;
  }
  let origin: string | null = null,
    token = 'magpie',
    inSection = false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inSection = trimmed === '[model_providers.magpie]';
      continue;
    }
    if (!inSection) continue;
    const urlMatch = trimmed.match(/^base_url\s*=\s*"([^"]+)"/);
    if (urlMatch?.[1]) origin = parseLocalOrigin(urlMatch[1]);
    const tokenMatch = trimmed.match(/^experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (tokenMatch?.[1]) token = tokenMatch[1];
  }
  if (!origin && /magpie/i.test(raw)) {
    const topUrl = raw.match(/^\s*openai_base_url\s*=\s*"([^"]+)"/m);
    if (topUrl?.[1]) origin = parseLocalOrigin(topUrl[1]);
  }
  return origin ? { origin, quotasUrl: `${origin}/v1/magpie/quotas`, bearerToken: token } : null;
}

const WINDOW_UNIT_RULES: ReadonlyArray<[RegExp, number]> = [
  [/(\d+)\s*(?:hours?|hrs?|h)\b/, 60],
  [/(\d+)\s*(?:days?|d)\b/, 1440],
  [/(\d+)\s*(?:minutes?|mins?|m)\b/, 1],
];
const NAMED_WINDOWS = new Map<string, number>([
  ['five_hour', 300],
  ['seven_day', 10080],
  ['weekly', 10080],
]);
const PROVIDER_MAP = new Map<string, BackendKind>([
  ['codex', 'codex'],
  ['claude', 'claude-code'],
]);

export function parseWindowMinutes(name: string): number | null {
  const s = name.trim().toLowerCase();
  if (!s) return null;
  for (const [re, mult] of WINDOW_UNIT_RULES) {
    const m = s.match(re);
    if (m) return Number(m[1]) * mult;
  }
  return NAMED_WINDOWS.get(s) ?? null;
}

function parseMagpieWindow(raw: unknown): QuotaWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Record<string, unknown>;
  const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : 'window';
  const usedPct = num(w.used),
    remPct = num(w.remaining);
  const usedFraction = usedPct !== null ? clamp01(usedPct / 100) : remPct !== null ? clamp01(1 - remPct / 100) : null;
  const exhausted = (remPct !== null && remPct <= 0) || (usedFraction !== null && usedFraction >= 1);
  return {
    name,
    windowMinutes: parseWindowMinutes(name),
    usedFraction,
    resetsAt: parseIsoMs(w.resetsAt),
    status: exhausted ? 'exhausted' : quotaStatus(usedFraction),
  };
}

export function parseMagpieQuotasPayload(doc: unknown, now: number): Partial<Record<BackendKind, QuotaSnapshot[]>> {
  const data = doc && typeof doc === 'object' ? (doc as { data?: unknown }).data : null;
  if (!Array.isArray(data)) return {};
  const grouped: Record<BackendKind, Record<string, unknown>[]> = { 'claude-code': [], codex: [], antigravity: [] };
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const backend = typeof rec.provider === 'string' ? PROVIDER_MAP.get(rec.provider.toLowerCase()) : undefined;
    if (!backend || (rec.kind !== undefined && rec.kind !== 'subscription') || !Array.isArray(rec.windows) || !rec.windows.length) continue;
    grouped[backend].push(rec);
  }
  const out: Partial<Record<BackendKind, QuotaSnapshot[]>> = {};
  for (const backend of ['codex', 'claude-code'] as const) {
    const items = grouped[backend];
    if (!items.length) continue;
    out[backend] = items.map((rec, idx) => {
      const rawPlan = typeof rec.plan === 'string' ? rec.plan.trim() : '';
      const plan = rawPlan ? rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1) : null;
      return {
        backend,
        group: items.length > 1 ? `账号 ${idx + 1}${plan ? ` · ${plan}` : ''}` : null,
        plan,
        windows: (rec.windows as unknown[]).map(parseMagpieWindow).filter((w): w is QuotaWindow => w !== null),
        provenance: 'reported' as const,
        fetchedAt: parseIsoMs(rec.readAt) ?? now,
      };
    });
  }
  return out;
}

export async function fetchMagpieQuotas(opts?: {
  codexHome?: string;
  timeoutMs?: number;
  now?: number;
  fetchFn?: typeof fetch;
}): Promise<MagpieQuotaResult | null> {
  const gw = resolveMagpieGateway(opts?.codexHome);
  const fetchFn = opts?.fetchFn ?? globalThis.fetch;
  if (!gw || typeof fetchFn !== 'function') return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? 3000);
  try {
    const res = await fetchFn(gw.quotasUrl, { method: 'GET', headers: { Authorization: `Bearer ${gw.bearerToken}` }, signal: ctrl.signal });
    if (!res.ok) return null;
    return { byBackend: parseMagpieQuotasPayload(await res.json(), opts?.now ?? Date.now()), gatewayOrigin: gw.origin };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
