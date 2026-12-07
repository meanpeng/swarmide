import type { TestContext } from 'node:test';
import type { Store } from '../../src/db/store';
import { createKernel } from '../../src/kernel';
import { makeFakeAdapters } from './flow';

/** Inspect or inject fixture state on the same SQLite connection as the kernel. */
export function databaseForTest(store: Store) {
  return store['kernelDb'];
}

export async function memoryKernel(
  t: TestContext,
  adapters = makeFakeAdapters(),
  options: Pick<NonNullable<Parameters<typeof createKernel>[0]>, 'orchestrator'> = {},
) {
  const kernel = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, ...options });
  t.after(() => kernel.close());
  return kernel;
}
