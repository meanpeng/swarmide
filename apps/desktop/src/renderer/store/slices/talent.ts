import type { FieldRecord, KernelClient, TalentCandidate, TalentProfileListResult, TalentUpdatedEvent } from '@swarmide/shared';
import type { SwarmState } from '../swarmTypes';
import { EventRing, SKIP, type SyncContext } from '../sync/context';

type TalentSeqs = readonly [number, number, number];

/**
 * Talent list / field records / profiles. Each of the three sub-slices has its own request epoch so
 * a slow bundle never overwrites a newer single-slice refresh; mutations await (or reuse) one
 * coalesced bundle refresh unless a matching `talent/updated` event already arrived.
 */
export class TalentSlice {
  private listSeq = 0;
  private recordsSeq = 0;
  private profilesSeq = 0;
  private readonly events = new EventRing<TalentUpdatedEvent>(30);
  private inFlightRefresh: Promise<void> | null = null;

  constructor(private readonly ctx: SyncContext) {}

  teardown(): void { this.inFlightRefresh = null; }

  nextSeqs(): TalentSeqs { return [++this.listSeq, ++this.recordsSeq, ++this.profilesSeq] as const; }
  nextListSeq(): number { return ++this.listSeq; }
  isLatestListSeq(seq: number): boolean { return this.listSeq === seq; }

  applySlices(
    patch: Partial<SwarmState>,
    [tSeq, rSeq, pSeq]: TalentSeqs,
    talent?: TalentCandidate[],
    fieldRecords?: FieldRecord[],
    talentProfiles?: TalentProfileListResult | null,
  ): void {
    if (talent !== undefined && this.listSeq === tSeq) patch.talent = talent;
    if (fieldRecords !== undefined && this.recordsSeq === rSeq) patch.fieldRecords = fieldRecords;
    if (talentProfiles !== undefined && this.profilesSeq === pSeq) patch.talentProfiles = talentProfiles;
  }

  onUpdated(c: KernelClient, ev: TalentUpdatedEvent, gen: number): void {
    this.events.push(ev);
    void this.triggerRefresh(c, gen);
  }

  triggerRefresh(c: KernelClient, gen = this.ctx.connectionGen): Promise<void> {
    const run = this.refreshBundle(c, gen).finally(() => {
      if (this.inFlightRefresh === run) this.inFlightRefresh = null;
    });
    this.inFlightRefresh = run;
    return run;
  }

  private async refreshBundle(c: KernelClient, gen: number): Promise<void> {
    const { ctx } = this;
    const seqs = this.nextSeqs();
    const [talentRes, recordsRes, profilesRes] = await Promise.allSettled([
      c.call('talent/list', {}), c.call('fieldRecord/list', {}), c.call('talent/profiles', {}),
    ]);
    if (ctx.disposed || ctx.connectionGen !== gen || ctx.state.client !== c) return;
    const patch: Partial<SwarmState> = {};
    this.applySlices(
      patch, seqs,
      talentRes.status === 'fulfilled' ? talentRes.value : undefined,
      recordsRes.status === 'fulfilled' ? recordsRes.value : undefined,
      profilesRes.status === 'fulfilled' ? profilesRes.value : undefined,
    );
    if (Object.keys(patch).length) ctx.setState(patch, SKIP);
  }

  async refreshProfiles(): Promise<TalentProfileListResult | null> {
    const { ctx } = this;
    const c = ctx.state.client;
    if (!c) return null;
    const gen = ctx.connectionGen;
    const pSeq = ++this.profilesSeq;
    const res = await c.call('talent/profiles', {});
    if (!ctx.disposed && ctx.connectionGen === gen && ctx.state.client === c && this.profilesSeq === pSeq) {
      ctx.setState({ talentProfiles: res }, SKIP);
    }
    return res;
  }

  /** Must stay `async`: `requireClient` throws synchronously and callers rely on a rejected promise. */
  async runMutation<T>(
    fn: (c: KernelClient) => Promise<T>,
    matchesEvent: (ev: TalentUpdatedEvent, result: T) => boolean,
    shouldRefresh: (result: T) => boolean = () => true,
  ): Promise<T> {
    const { ctx } = this;
    const c = ctx.requireClient();
    const gen = ctx.connectionGen;
    const beforeSeq = this.events.seq;
    const result = await fn(c);
    if (ctx.disposed || ctx.connectionGen !== gen || ctx.state.client !== c || !shouldRefresh(result)) return result;
    if (this.events.hasSince(beforeSeq, (ev) => matchesEvent(ev, result))) {
      if (this.inFlightRefresh) await this.inFlightRefresh;
    } else {
      await this.triggerRefresh(c, gen);
    }
    return result;
  }
}
