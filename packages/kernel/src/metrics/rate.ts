import { LIVE_TOKEN_RATE_WINDOW_MS, type NormEvent, type TokenRate, type TokenTotals } from '@swarmide/shared';

const CJK = /[　-鿿가-힯豈-﫿＀-￯]/g;
const round1 = (v: number) => Math.round(v * 10) / 10;

export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return cjk + (text.length - cjk) / 4;
}

export interface RateMeterOptions { windowMs?: number; durationReported?: boolean; }

export class TokenRateMeter {
  private readonly windowMs: number;
  private readonly durationReported: boolean;
  private factor = 1;
  private samples: { t: number; tokens: number }[] = [];
  private activeSince: number | null = null;
  private turnEstTokens = 0;
  private turnStreamMs = 0;
  private turnHadDeltas = false;
  private current: TokenRate | null = null;

  constructor(opts: RateMeterOptions = {}) {
    this.windowMs = opts.windowMs ?? LIVE_TOKEN_RATE_WINDOW_MS;
    this.durationReported = opts.durationReported ?? false;
  }

  get value(): TokenRate | null { return this.current; }
  get calibration(): number { return this.factor; }

  onEvent(ev: NormEvent): TokenRate | null {
    switch (ev.type) {
      case 'turn_started':
        this.turnEstTokens = 0;
        this.turnStreamMs = 0;
        this.turnHadDeltas = false;
        this.resetWindow();
        return null;
      case 'text_delta': case 'thought_delta': return this.onDelta(ev.at, ev.text);
      case 'tool_call': case 'approval_request':
        this.resetWindow();
        return null;
      case 'tool_update':
        if (ev.status === 'in_progress' || ev.status === 'pending' || ev.status === 'awaiting_approval') this.resetWindow();
        return null;
      case 'turn_end': return this.onTurnEnd(ev.at, ev.totals, ev.durationMs);
      default: return null;
    }
  }

  private resetWindow(): void {
    this.activeSince = null;
    this.samples = [];
  }

  private onDelta(at: number, text: string): TokenRate | null {
    const est = estimateTokens(text);
    this.turnEstTokens += est;
    this.turnHadDeltas = true;
    const last = this.samples.at(-1);
    if (this.activeSince === null || (last && at - last.t >= this.windowMs)) {
      this.resetWindow();
      this.activeSince = at;
      this.samples = [{ t: at, tokens: est }];
      return null;
    }
    if (last && at > last.t) this.turnStreamMs += at - last.t;
    this.samples.push({ t: at, tokens: est });
    const windowStart = Math.max(at - this.windowMs, this.activeSince);
    this.samples = this.samples.filter((s) => s.t >= windowStart);
    const span = at - windowStart;
    if (span < 250) return null;
    const tokens = this.samples.filter((s) => s.t > windowStart).reduce((a, s) => a + s.tokens, 0) * this.factor;
    this.current = { tokensPerSecond: round1(tokens / (span / 1000)), basis: 'live', provenance: 'estimated', updatedAt: at };
    return this.current;
  }

  private onTurnEnd(at: number, totals: TokenTotals | null, durationMs: number | null): TokenRate | null {
    const reportedTokens = totals
      ? (totals.outputTokens !== null && totals.outputTokens > 0
        ? totals.outputTokens
        : totals.reasoningTokens !== null && totals.reasoningTokens > 0
          ? totals.reasoningTokens
          : null)
      : null;
    if (this.turnHadDeltas && reportedTokens !== null && reportedTokens > 0 && this.turnEstTokens > 0) {
      this.factor = Math.min(4, Math.max(0.25, reportedTokens / this.turnEstTokens));
    }
    this.resetWindow();
    const tokens = reportedTokens ?? (this.turnHadDeltas && this.turnEstTokens > 0 ? this.turnEstTokens * this.factor : null);
    const useStreamMs = this.turnStreamMs >= 250;
    const effectiveMs = useStreamMs ? this.turnStreamMs : (durationMs !== null && durationMs > 0 ? durationMs : null);
    if (tokens !== null && tokens > 0 && effectiveMs !== null && effectiveMs > 0) {
      this.current = {
        tokensPerSecond: round1(tokens / (effectiveMs / 1000)),
        basis: 'turn_avg',
        provenance: reportedTokens !== null && !useStreamMs && this.durationReported ? 'reported' : 'estimated',
        updatedAt: at,
      };
      return this.current;
    }
    return this.current;
  }
}
