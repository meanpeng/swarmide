/** Full-value projections for one active task, keyed by entity. */
export class EventSequence {
  private floor = 0;
  private readonly latest = new Map<string, number>();
  reset(floor = 0) {
    this.floor = floor;
    this.latest.clear();
  }
  get(key: string) {
    return this.latest.get(key) ?? this.floor;
  }
  accept(key: string, seq: number) {
    if (seq <= this.get(key)) return false;
    this.latest.set(key, seq);
    return true;
  }
}
