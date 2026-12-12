import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { createKernel } from '../../src/kernel';
import { makeFakeAdapters } from './flow';

export function initExperienceRepo(dir: string, file: string, content: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('config', 'user.email', 'test@swarmide.local');
  git('config', 'user.name', 'SwarmIDE Test');
  const fixture = path.join(dir, file);
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, content, 'utf8');
  git('add', file);
  git('commit', '-q', '-m', 'init');
}

export async function experienceFixture(t: TestContext, prefix: string, { title = '经验测试', withGit = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'repo');
  let kernel: Awaited<ReturnType<typeof createKernel>> | undefined;
  t.after(async () => {
    try {
      await kernel?.close();
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  if (withGit) initExperienceRepo(projectDir, 'packages/kernel/src/db/store.ts', '// init\n');

  const adapters = makeFakeAdapters();
  kernel = await createKernel({
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),
    startMcp: false,
    adapters,
    orchestrator: { experienceMirrorEnabled: true },
  });
  const snap = await kernel.orchestrator.createTask({
    title,
    projectDir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  return { base, dataDir, projectDir, k: kernel, adapters, taskId: snap.task.id, lead: snap.seats[0]! };
}
