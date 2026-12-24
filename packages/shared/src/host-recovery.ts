/**
 * Shared contracts for host crash/shutdown interruption reasons and auto-resume skip reasons.
 * Classified purely from typed codes — never by parsing user-facing prose.
 */

export type HostInterruptOrigin = 'host_crash' | 'host_shutdown';

export type HostResumeBlockReason =
  | 'loop'
  | 'task_paused'
  | 'awaiting_user'
  | 'awaiting_approval'
  | 'quota_exhausted'
  | 'expired'
  | 'backend_unavailable';

export const HOST_RESUME_BLOCKED_PREFIX = 'host_resume_blocked:' as const;
export type HostResumeBlockedStatusReason = `${typeof HOST_RESUME_BLOCKED_PREFIX}${HostResumeBlockReason}`;
export type HostInterruptedStatusReason = HostInterruptOrigin | HostResumeBlockedStatusReason;

export const AUTO_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isHostInterruptOrigin(reason: string | null | undefined): reason is HostInterruptOrigin {
  return reason === 'host_crash' || reason === 'host_shutdown';
}

export function hostResumeBlockReasonOf(reason: string | null | undefined): HostResumeBlockReason | null {
  if (!reason || !reason.startsWith(HOST_RESUME_BLOCKED_PREFIX)) return null;
  const code = reason.slice(HOST_RESUME_BLOCKED_PREFIX.length);
  switch (code) {
    case 'loop':
    case 'task_paused':
    case 'awaiting_user':
    case 'awaiting_approval':
    case 'quota_exhausted':
    case 'expired':
    case 'backend_unavailable':
      return code;
    default:
      return null;
  }
}

export function isHostInterruptedStatusReason(reason: string | null | undefined): reason is HostInterruptedStatusReason {
  return isHostInterruptOrigin(reason) || hostResumeBlockReasonOf(reason) !== null;
}

export function hostResumeBlockedReason(code: HostResumeBlockReason): HostResumeBlockedStatusReason {
  return `${HOST_RESUME_BLOCKED_PREFIX}${code}`;
}
