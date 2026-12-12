import type { AutoApprovalSummaryPayload, EngineSessionId } from '@swarmide/shared';
import type { ActiveTurnState } from './ports';

const MAX_LISTED = 40;
const clip = (s: string, n = 240) => (s.length > n ? `${s.slice(0, n)}…` : s);

interface TurnLedger {
  sandbox: Map<string, string>;
  policy: { command: string | null; title: string; reason: string }[];
}

export class AutoApprovalLedger {
  private readonly sandboxSessions = new Set<EngineSessionId>();
  private readonly turns = new WeakMap<ActiveTurnState, TurnLedger>();

  private ledger(turn: ActiveTurnState): TurnLedger {
    return this.turns.get(turn) ?? this.turns.set(turn, { sandbox: new Map(), policy: [] }).get(turn)!;
  }

  markSandboxSession(sessionId: EngineSessionId, on: boolean): void {
    if (on) this.sandboxSessions.add(sessionId);
    else this.sandboxSessions.delete(sessionId);
  }
  isSandboxSession(sessionId: EngineSessionId): boolean {
    return this.sandboxSessions.has(sessionId);
  }
  onShellCall(turn: ActiveTurnState, toolCallId: string, command: string | null): void {
    if (this.sandboxSessions.has(turn.sessionId) && command) this.ledger(turn).sandbox.set(toolCallId, command);
  }
  onApprovalRequest(turn: ActiveTurnState, toolCallId: string | null): void {
    if (toolCallId) this.turns.get(turn)?.sandbox.delete(toolCallId);
  }
  onToolFinished(turn: ActiveTurnState, toolCallId: string, status: string, error: string | undefined): void {
    if (status === 'denied' || (status === 'failed' && error && /(has been denied|permission to use|not allowed)/i.test(error)))
      this.turns.get(turn)?.sandbox.delete(toolCallId);
  }
  recordPolicy(turn: ActiveTurnState, entry: TurnLedger['policy'][number]): () => void {
    const { policy } = this.ledger(turn);
    policy.push(entry);
    return () => {
      const index = policy.indexOf(entry);
      if (index >= 0) policy.splice(index, 1);
    };
  }

  take(turn: ActiveTurnState, handle: string): AutoApprovalSummaryPayload | null {
    const l = this.turns.get(turn);
    this.turns.delete(turn);
    if (!l) return null;
    const sandbox = [...l.sandbox.values()];
    if (sandbox.length === 0 && l.policy.length === 0) return null;
    return {
      type: 'auto_approval_summary',
      seatId: turn.seatId,
      handle,
      sandboxTotal: sandbox.length,
      policyTotal: l.policy.length,
      sandbox: sandbox.slice(-MAX_LISTED).map((command) => ({ command: clip(command) })),
      policy: l.policy
        .slice(-MAX_LISTED)
        .map((p) => ({ command: p.command ? clip(p.command) : null, title: clip(p.title, 120), reason: clip(p.reason) })),
    };
  }

  static bodyOf(p: AutoApprovalSummaryPayload): string {
    const parts = [...(p.sandboxTotal > 0 ? [`沙箱内 ${p.sandboxTotal}`] : []), ...(p.policyTotal > 0 ? [`策略 ${p.policyTotal}`] : [])];
    return `@${p.handle} 本轮自动放行 ${p.sandboxTotal + p.policyTotal} 条：${parts.join(' / ')}`;
  }
}
