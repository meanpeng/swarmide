import type { DeliveryPreflightResult, HandoffPayload } from '@swarmide/shared';

type PreflightReturn = Extract<HandoffPayload, { type: 'delivery_preflight_failed' }>;

const FAILED_RUN: PreflightReturn['reason'] = 'failed';
const FAILED_CHECK: DeliveryPreflightResult['status'] = 'failed';

/**
 * A returned candidate counts toward the check-failure escalation only when a configured check actually failed;
 * a stale run (the candidate or its checks changed mid-run) does not. Also reads stored payloads, so fields are checked.
 */
export function isCheckFailure(p: { reason?: unknown; preflight?: unknown }): boolean {
  return (
    p.reason === FAILED_RUN &&
    Array.isArray(p.preflight) &&
    p.preflight.some(
      (result: unknown) => typeof result === 'object' && result !== null && 'status' in result && result.status === FAILED_CHECK,
    )
  );
}
