/**
 * Classification of engine failures into user-actionable seat states with clear Chinese status reasons.
 * - `quota`: backend usage quota exhausted -> `quota_blocked` (no automatic cross-backend fallback).
 * - `transient`: capacity / availability outage (HTTP 503/529, "No capacity available", UNAVAILABLE, overloaded)
 *   -> `failed` with a `[服务暂不可用]` reason; the user can `seat/retry` later or switch models.
 * - `auth`: the CLI login expired or was revoked. Retrying cannot help: stop at once and ask for a new login.
 * - `content_policy`: backend content screening rejected the request. Stop automatic retries.
 */
import type { BackendKind } from '@swarmide/shared';

export type FailureClass = 'quota' | 'transient' | 'content_policy' | 'auth' | 'other';

const CONTENT_POLICY =
  /flagged for possible cybersecurity risk|\b(?:content_filter(?:ed)?|safety_policy(?:_violation)?|content_policy_violation)\b|blocked by (?:the )?(?:content filter|safety policy)/i;
const QUOTA = /quota|rate.?limit|5-hour|usage limit|insufficient_quota/i;
const AUTH =
  /refresh token|(?:sign|log) in again|not logged in|please (?:run )?(?:\/login|log ?in|sign in)|invalid (?:api key|authentication credentials)|authentication_error|token (?:has )?expired|\b401\b.*unauthorized|unauthorized.*\b401\b/i;
const TRANSIENT =
  /\b(503|529|502|504)\b|no capacity|capacity (?:is )?(?:un)?available|unavailable|overloaded|server is busy|temporarily|try again later|ECONNRESET|ETIMEDOUT|socket hang up/i;

/** Prefix of `Seat.statusReason` for transient outages (contract 0.3.0). */
export const TRANSIENT_REASON_PREFIX = '[服务暂不可用]';

export function classifyFailure(message: string | null | undefined): FailureClass {
  const m = message ?? '';
  if (CONTENT_POLICY.test(m)) return 'content_policy';
  if (QUOTA.test(m)) return 'quota';
  if (AUTH.test(m)) return 'auth';
  if (TRANSIENT.test(m)) return 'transient';
  return 'other';
}

export function transientReason(backend: BackendKind, modelId: string, message: string): string {
  const raw = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${TRANSIENT_REASON_PREFIX} ${backend} / ${modelId} 当前容量不足或服务暂不可用（如 HTTP 503）。可稍后点「重试」，或切换到其他模型后重试。原始错误：${raw}`;
}

function contentPolicyReason(message: string): string {
  const raw = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `[后端内容风控] 已停止自动重试。请主控用 switch_model 切换后端后续办。原始错误：${raw}`;
}

const LOGIN_HINT: Readonly<Record<BackendKind, string>> = {
  codex: '在终端运行 codex login',
  'claude-code': '在终端运行 claude 并执行 /login',
  antigravity: '在终端运行 agy 并重新登录',
};

function authReason(backend: BackendKind, message: string): string {
  const raw = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `[需要重新登录] ${backend} 登录已失效，重试或重新派活都不会成功。请用户${LOGIN_HINT[backend]}，然后点「重试」。原始错误：${raw}`;
}

/** Reason for a failure that repeating the same request cannot fix, or null when a retry may help. */
export function permanentFailureReason(backend: BackendKind, message: string | null | undefined): string | null {
  const cls = classifyFailure(message);
  if (cls === 'content_policy') return contentPolicyReason(message!);
  return cls === 'auth' ? authReason(backend, message!) : null;
}
