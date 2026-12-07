import type { AbsPath, EventName, ExperienceEntry, SeatId } from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { Store } from '../db/store';

export interface ExperienceServiceDeps {
  readonly store: Store;
  readonly dataDir: AbsPath;
  readonly mirrorEnabled?: boolean;
  readonly syncMirrorFn?: (dataDir: AbsPath, projectDir: AbsPath, entries: ExperienceEntry[]) => AbsPath;
  now(): number;
  emit<E extends EventName>(event: E, payload: KernelEvents[E]): void;
  getActiveTurnKey(seatId: SeatId): string | null;
}
