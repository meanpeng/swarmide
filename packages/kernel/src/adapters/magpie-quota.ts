import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BackendKind, QuotaSnapshot, QuotaWindow } from '@swarmide/shared';
import { num, quotaStatus } from '../metrics/context';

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
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !LOCAL_HOSTS.has(u.hostname)) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * 从 ~/.codex/config.toml 中解析 Magpie 本地网关地址与凭证。
 * 仅在明确配置了 Magpie 本地转发时返回配置，不硬编码探测未知端口。
 */
export function resolveMagpieGateway(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')): MagpieGatewayConfig | null {
  const cfgPath = path.join(codexHome, 'config.toml');
  let raw: string;
  try {
    raw = fs.readFileSync(cfgPath, 'utf8');
  } catch {
    return null;
  }

  let origin: string | null = null;
  let token = 'magpie';

  // 1. 优先读取 [model_providers.magpie] 段落
  const lines = raw.split(/\r?\n/);
  let inMagpieSection = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[.+\]$/.test(trimmed)) {
      inMagpieSection = trimmed === '[model_providers.magpie]';
      continue;
    }
    if (!inMagpieSection) continue;
    const urlMatch = trimmed.match(/^base_url\s*=\s*"([^"]+)"/);
    if (urlMatch?.[1]) origin = parseLocalOrigin(urlMatch[1]);
    const tokenMatch = trimmed.match(/^experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (tokenMatch?.[1]) token = tokenMatch[1];
  }

  // 2. 兜底读取顶层 openai_base_url（前提是配置中明确提及 magpie）
  if (!origin && /magpie/i.test(raw)) {
    const topUrl = raw.match(/^\s*openai_base_url\s*=\s*"([^"]+)"/m);
    if (topUrl?.[1]) origin = parseLocalOrigin(topUrl[1]);
  }

  if (!origin) return null;
  return { origin, quotasUrl: `${origin}/v1/magpie/quotas`, bearerToken: token };
}

export function parseWindowMinutes(name: string): number | null {
  const s = name.trim().toLowerCase();
  if (!s) return null;
  const hourMatch = s.match(/(\d+)\s*(?:hours?|hrs?|h)\b/);
  if (hourMatch) return Number(hourMatch[1]) * 60;
  const dayMatch = s.match(/(\d+)\s*(?:days?|d)\b/);
  if (dayMatch) return Number(dayMatch[1]) * 1440;
  const minMatch = s.match(/(\d+)\s*(?:minutes?|mins?|m)\b/);
  if (minMatch) return Number(minMatch[1]);
  if (s === 'five_hour') return 300;
  if (s === 'seven_day' || s === 'weekly') return 10080;
  return null;
}

function formatPlanLabel(plan: unknown): string | null {
  if (typeof plan !== 'string') return null;
  const trimmed = plan.trim();
  if (!trimmed) return null;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function parseMagpieWindow(raw: unknown): QuotaWindow | null {
  if (!raw || typeof raw !== 'object') return null;
  const w = raw as Record<string, unknown>;
  const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : 'window';
  const usedPct = num(w.used);
  const remPct = num(w.remaining);
  let usedFraction: number | null = null;
  if (usedPct !== null) usedFraction = Math.max(0, Math.min(1, usedPct / 100));
  else if (remPct !== null) usedFraction = Math.max(0, Math.min(1, 1 - remPct / 100));
  const resetsMs = typeof w.resetsAt === 'string' ? Date.parse(w.resetsAt) : NaN;
  const exhausted = (remPct !== null && remPct <= 0) || (usedFraction !== null && usedFraction >= 1);
  return {
    name,
    windowMinutes: parseWindowMinutes(name),
    usedFraction,
    resetsAt: Number.isFinite(resetsMs) ? resetsMs : null,
    status: exhausted ? 'exhausted' : quotaStatus(usedFraction),
  };
}

export function parseMagpieQuotasPayload(doc: unknown, now: number): Partial<Record<BackendKind, QuotaSnapshot[]>> {
  if (!doc || typeof doc !== 'object') return {};
  const data = (doc as { data?: unknown }).data;
  if (!Array.isArray(data)) return {};

  const providerMap: Record<string, BackendKind> = { codex: 'codex', claude: 'claude-code' };
  const grouped: Record<BackendKind, Record<string, unknown>[]> = { 'claude-code': [], codex: [], antigravity: [] };

  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const provider = typeof rec.provider === 'string' ? rec.provider.toLowerCase() : '';
    const backend = providerMap[provider];
    if (!backend) continue;
    if (rec.kind !== undefined && rec.kind !== 'subscription') continue;
    if (!Array.isArray(rec.windows) || rec.windows.length === 0) continue;
    grouped[backend].push(rec);
  }

  const out: Partial<Record<BackendKind, QuotaSnapshot[]>> = {};
  for (const backend of ['codex', 'claude-code'] as const) {
    const items = grouped[backend];
    if (!items.length) continue;
    out[backend] = items.map((rec, idx) => {
      const plan = formatPlanLabel(rec.plan);
      const readMs = typeof rec.readAt === 'string' ? Date.parse(rec.readAt) : NaN;
      const windows = (rec.windows as unknown[]).map(parseMagpieWindow).filter((w): w is QuotaWindow => w !== null);
      const group = items.length > 1 ? `账号 ${idx + 1}${plan ? ` · ${plan}` : ''}` : null;
      return {
        backend,
        group,
        plan,
        windows,
        provenance: 'reported' as const,
        fetchedAt: Number.isFinite(readMs) ? readMs : now,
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
  if (!gw) return null;
  const fetchFn = opts?.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? 3000);
  try {
    const res = await fetchFn(gw.quotasUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${gw.bearerToken}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const doc = await res.json();
    const byBackend = parseMagpieQuotasPayload(doc, opts?.now ?? Date.now());
    return { byBackend, gatewayOrigin: gw.origin };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
