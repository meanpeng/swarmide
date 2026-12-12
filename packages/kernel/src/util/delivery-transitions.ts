/** Delivery states (`deliveries.state`). A delivery row is created `pending` (`BoardQueueRepo.insertDelivery`). */
export type DeliveryState = 'pending' | 'delivered' | 'consumed' | 'failed' | 'unknown_outcome';

/**
 * The delivery state changes the kernel performs, derived from every writer. `BoardQueueRepo.setDeliveryState`
 * rejects anything else; re-writing the current state is allowed. `consumed` is terminal.
 */
const NEXT: Readonly<Record<DeliveryState, readonly DeliveryState[]>> = {
  // `delivered`: a turn starts, or the mail is steered into a running turn.
  // `failed`: the review round stopped early or was disputed; the seat was dismissed; a checkpoint restore.
  pending: ['delivered', 'failed'],
  // `consumed`: turn ended normally, or a steer landed after its turn ended. `pending`: retryable turn error, rejected
  // steer, launch cancelled before sending. `failed`: quota / final error / launch failure / dismissal / restore.
  // `unknown_outcome`: session exited or closed mid-turn, host shutdown, cancelled steer or launch while sending,
  // startup crash recovery (`markDeliveredUnknown`).
  delivered: ['consumed', 'pending', 'failed', 'unknown_outcome'],
  // Recovery (`requeueStuckMail`) puts stuck mail back to `pending`; a checkpoint restore fails it.
  unknown_outcome: ['pending', 'failed'],
  // `pending`: recovery (`requeueStuckMail`; withdrawn or superseded review requests are skipped, see `stuckMailOfSeat`). `consumed`: a steer that was in flight when the seat was dismissed
  // (`closeSession` drops the steer without cancelling it) and then landed.
  failed: ['pending', 'consumed'],
  consumed: [],
};

export function canTransitionDelivery(from: DeliveryState, to: DeliveryState): boolean {
  return from === to || NEXT[from].includes(to);
}

/** States a delivery may be in for a write to `to` to be legal (including `to` itself). */
export function deliveryStatesBefore(to: DeliveryState): DeliveryState[] {
  return (Object.keys(NEXT) as DeliveryState[]).filter((from) => canTransitionDelivery(from, to));
}
