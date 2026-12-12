import type { SeatId } from '@swarmide/shared';

interface SteerRequest {
  done: Promise<void>;
  cancel: () => void;
}

export class SteerRequests {
  private readonly pending = new Map<SeatId, SteerRequest>();

  get(seatId: SeatId): Promise<void> | undefined {
    return this.pending.get(seatId)?.done;
  }
  set(seatId: SeatId, request: SteerRequest): void {
    this.pending.set(seatId, request);
  }
  cancel(seatId: SeatId): void {
    this.pending.get(seatId)?.cancel();
  }

  clear(seatId: SeatId, done?: Promise<void>): void {
    if (done === undefined || this.get(seatId) === done) this.pending.delete(seatId);
  }
}
