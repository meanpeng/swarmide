export type Disposable = (() => void) | { dispose(): void };

/** Owns synchronous cleanup in reverse registration order. */
export class DisposableStore {
  private readonly entries = new Set<Disposable>();
  private disposed = false;

  add<T extends Disposable>(entry: T): T {
    if (this.disposed) this.release(entry);
    else this.entries.add(entry);
    return entry;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const entries = [...this.entries].reverse();
    this.entries.clear();
    const errors: unknown[] = [];
    for (const entry of entries) {
      try {
        this.release(entry);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Resource disposal failed');
  }

  private release(entry: Disposable): void {
    if (typeof entry === 'function') entry();
    else entry.dispose();
  }
}
