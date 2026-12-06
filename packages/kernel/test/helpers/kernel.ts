import type { TestContext } from 'node:test';
import { createKernel } from '../../src/kernel';
import { makeFakeAdapters } from './flow';

export async function memoryKernel(
  t: TestContext,
  adapters = makeFakeAdapters(),
  options: Pick<NonNullable<Parameters<typeof createKernel>[0]>, 'orchestrator'> = {},
) {
  const kernel = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, ...options });
  t.after(() => kernel.close());
  return kernel;
}
