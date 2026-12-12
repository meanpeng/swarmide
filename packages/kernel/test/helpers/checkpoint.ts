/** Shared fixtures for the checkpoint test files: a real Git repo, a kernel on fake adapters and a writer seat. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import type { BoardRecord, TaskId } from '@swarmide/shared';
import type { StoredTurnMessage } from '../../src/util/turn-message';
import { createKernel } from '../../src/kernel';
import { gitOrThrow } from '../../src/worktree/git';
import { type FlowAdapter, hireSeats, makeFakeAdapters } from './flow';

export const git = (dir: string, ...args: string[]) => gitOrThrow(dir, args);
export const put = (dir: string, name: string, value: string) => fs.writeFile(path.join(dir, name), value);
export const get = (dir: string, name: string) => fs.readFile(path.join(dir, name), 'utf8');
export const marker = (event: BoardRecord) => (event.payload as StoredTurnMessage | null)?.checkpoint;

export async function until<T>(probe: () => T | undefined, label: string): Promise<T> {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const value = probe();
    if (value) return value;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export async function sendLead(
  kernel: Awaited<ReturnType<typeof createKernel>>,
  adapter: FlowAdapter,
  taskId: TaskId,
  clientMessageId: string,
  text: string,
  label: string,
) {
  await kernel.rpc.call('composer/send', { taskId, clientMessageId, text, mentions: [], focusSeatId: null });
  return until(() => adapter.sent.find((entry) => entry.input.text.includes(text)), label);
}

export function createCheckpointTask(kernel: Awaited<ReturnType<typeof createKernel>>, title: string, projectDir: string) {
  return kernel.rpc.call('task/create', {
    title,
    projectDir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
}

export async function fixture(t: TestContext, persistent = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'swarmide-turn-checkpoint-test-'));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await put(repo, '.gitignore', 'ignored.txt\n');
  await put(repo, 'tracked.txt', 'initial');
  await put(repo, 'deleted.txt', 'initial');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'initial');
  await put(repo, 'tracked.txt', 'main unsaved');
  await git(repo, 'add', 'tracked.txt');
  await put(repo, 'tracked.txt', 'main unstaged');
  await put(repo, 'main-only.txt', 'main local file');

  const adapters = makeFakeAdapters(false);
  const open = (engines = makeFakeAdapters(false)) =>
    createKernel({
      dataDir: root,
      dbPath: persistent ? path.join(root, 'kernel.sqlite') : ':memory:',
      startMcp: false,
      sweepOrphans: false,
      worktreeRoot: path.join(root, 'wt'),
      adapters: engines,
      worktree: { cloneDepDirs: [] },
    });
  const kernel = await open(adapters);
  t.after(async () => {
    await kernel.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const task = await createCheckpointTask(kernel, 'Checkpoint test', repo);
  const taskId = task.task.id;
  const [seat] = await hireSeats(kernel.orchestrator, taskId, task.task.leadSeatId, [
    { handle: 'writer', access: 'write', backend: 'codex', modelId: 'codex' },
  ]);
  const sourceLead = await until(() => adapters['claude-code'].sent[0], 'staffing acknowledgement');
  adapters['claude-code'].finish(sourceLead.handle);
  await until(() => kernel.store.board.page(taskId, undefined, 10).find((e) => marker(e)?.scope === 'task'), 'staffing checkpoint');
  const wt = seat?.worktree;
  assert.ok(wt);
  const send = async (message: string) => {
    const expected = adapters.codex.sent.length;
    await kernel.rpc.call('composer/send', { taskId, clientMessageId: message, text: message, mentions: [], focusSeatId: seat.id });
    return until(() => adapters.codex.sent[expected], message);
  };
  const finish = (handle: Parameters<typeof adapters.codex.finish>[0], body?: string) => {
    const observed = kernel.store.board.headSeq(taskId) ?? 0;
    if (body) adapters.codex.text(handle, body);
    adapters.codex.finish(handle);
    return until(() => kernel.store.board.eventsAfter(taskId, observed).find((event) => marker(event)?.scope === 'seat'), 'checkpoint row');
  };
  const checkMain = async () => {
    assert.equal(await git(repo, 'show', ':tracked.txt'), 'main unsaved');
    assert.equal(await get(repo, 'tracked.txt'), 'main unstaged');
    assert.equal(await get(repo, 'main-only.txt'), 'main local file');
    assert.equal((await git(repo, 'branch', '--show-current')).trim(), 'main');
  };
  return { kernel, open, taskId, leadId: task.task.leadSeatId, repo, wt, seat, adapters, send, finish, checkMain };
}
