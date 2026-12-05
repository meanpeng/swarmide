import type { AutoApprovalSummaryPayload, EngineSessionId, SeatId } from '@swarmide/shared';

const MAX_LISTED = 40;
const clip = (s: string, n = 240) => (s.length > n ? `${s.slice(0, n)}…` : s);

interface SeatLedger { sandbox: Map<string, string>; policy: { command: string | null; title: string; reason: string }[]; }

export class AutoApprovalLedger {
  private readonly sandboxSessions = new Set<EngineSessionId>();
  private readonly seats = new Map<SeatId, SeatLedger>();

  private seat(seatId: SeatId): SeatLedger {
    return this.seats.get(seatId) ?? this.seats.set(seatId, { sandbox: new Map(), policy: [] }).get(seatId)!;
  }

  markSandboxSession(sessionId: EngineSessionId, on: boolean): void { if (on) this.sandboxSessions.add(sessionId); else this.sandboxSessions.delete(sessionId); }
  isSandboxSession(sessionId: EngineSessionId): boolean { return this.sandboxSessions.has(sessionId); }
  onShellCall(seatId: SeatId, sessionId: EngineSessionId, toolCallId: string, command: string | null): void { if (this.sandboxSessions.has(sessionId) && command) this.seat(seatId).sandbox.set(toolCallId, command); }
  onApprovalRequest(seatId: SeatId, toolCallId: string | null): void { if (toolCallId) this.seats.get(seatId)?.sandbox.delete(toolCallId); }
  onToolFinished(seatId: SeatId, toolCallId: string, status: string, error: string | undefined): void {
    if (status === 'denied' || (status === 'failed' && error && /(has been denied|permission to use|not allowed)/i.test(error))) this.seats.get(seatId)?.sandbox.delete(toolCallId);
  }
  recordPolicy<T extends { command: string | null; title: string; reason: string }>(seatId: SeatId, entry: T): T { this.seat(seatId).policy.push(entry); return entry; }
  discardPolicy(seatId: SeatId, entry: object): void { const l = this.seats.get(seatId), i = l ? l.policy.indexOf(entry as never) : -1; if (l && i >= 0) l.policy.splice(i, 1); }

  take(seatId: SeatId, handle: string): AutoApprovalSummaryPayload | null {
    const l = this.seats.get(seatId);
    this.seats.delete(seatId);
    if (!l) return null;
    const sandbox = [...l.sandbox.values()];
    if (sandbox.length === 0 && l.policy.length === 0) return null;
    return {
      type: 'auto_approval_summary', seatId, handle, sandboxTotal: sandbox.length, policyTotal: l.policy.length,
      sandbox: sandbox.slice(0, MAX_LISTED).map((command) => ({ command: clip(command) })),
      policy: l.policy.slice(0, MAX_LISTED).map((p) => ({ command: p.command ? clip(p.command) : null, title: clip(p.title, 120), reason: p.reason })),
    };
  }

  static bodyOf(p: AutoApprovalSummaryPayload): string {
    const parts = [...(p.sandboxTotal > 0 ? [`沙箱内 ${p.sandboxTotal}`] : []), ...(p.policyTotal > 0 ? [`策略 ${p.policyTotal}`] : [])];
    return `@${p.handle} 本轮自动放行 ${p.sandboxTotal + p.policyTotal} 条：${parts.join(' / ')}`;
  }
}
