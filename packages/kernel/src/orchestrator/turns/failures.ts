/**
 * Classification of engine failures into user-actionable seat states with clear Chinese status reasons.
 * - `quota`: backend usage quota exhausted -> `quota_blocked` (no automatic cross-backend fallback).
 * - `transient`: capacity / availability outage (HTTP 503/529, "No capacity available", UNAVAILABLE, overloaded)
 *   -> `failed` with a `[服务暂不可用]` reason; the user can `seat/retry` later or switch models.
 * - `content_policy`: backend content screening rejected the request. Stop automatic retries.
 */
import type { BackendKind } from '@swarmide/shared';

export type FailureClass = 'quota' | 'transient' | 'content_policy' | 'other';

const CONTENT_POLICY =
  /flagged for possible cybersecurity risk|\b(?:content_filter(?:ed)?|safety_policy(?:_violation)?|content_policy_violation)\b|blocked by (?:the )?(?:content filter|safety policy)/i;
const QUOTA = /quota|rate.?limit|5-hour|usage limit|insufficient_quota/i;
const TRANSIENT =
  /\b(503|529|502|504)\b|no capacity|capacity (?:is )?(?:un)?available|unavailable|overloaded|server is busy|temporarily|try again later|ECONNRESET|ETIMEDOUT|socket hang up/i;

/** Prefix of `Seat.statusReason` for transient outages (contract 0.3.0). */
export const TRANSIENT_REASON_PREFIX = '[服务暂不可用]';

export function classifyFailure(message: string | null | undefined): FailureClass {
  const m = message ?? '';
  if (CONTENT_POLICY.test(m)) return 'content_policy';
  if (QUOTA.test(m)) return 'quota';
  if (TRANSIENT.test(m)) return 'transient';
  return 'other';
}

export function transientReason(backend: BackendKind, modelId: string, message: string): string {
  const raw = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${TRANSIENT_REASON_PREFIX} ${backend} / ${modelId} 当前容量不足或服务暂不可用（如 HTTP 503）。可稍后点「重试」，或切换到其他模型后重试。原始错误：${raw}`;
}

export function contentPolicyReason(message: string): string {
  const raw = message.replace(/\s+/g, ' ').trim().slice(0, 200);
  return `[后端内容风控] 已停止自动重试。请主控用 switch_model 切换后端后续办。原始错误：${raw}`;
}
