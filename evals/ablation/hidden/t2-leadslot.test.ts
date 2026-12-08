// Hidden probe tests for task T2 (dedicated per-backend lead slot). Copied into packages/kernel/test/ at scoring time only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { waitFor } from './helpers/adapters';
import { hireSeats, makeEnv } from './helpers/flow';

const lead = (backend: 'claude-code' | 'codex') => ({ backend, modelId: 'm', effort: null });
async function fullPool() {
  const env = makeEnv({ maxGlobal: 4, maxPerBackend: 3 });
  const snap = await env.orch.createTask({ title: 'c', projectDir: null, lead: lead('claude-code'), permission: 'ask' });
  const taskId = snap.task.id, leadId = snap.task.leadSeatId;
  const seats = await hireSeats(env.orch, taskId, leadId, [
    { handle: '甲', access: 'read', backend: 'claude-code', modelId: 'm' },
    { handle: '乙', access: 'read', backend: 'claude-code', modelId: 'm' },
    { handle: '丙', access: 'read', backend: 'claude-code', modelId: 'm' },
    { handle: '丁', access: 'read', backend: 'claude-code', modelId: 'm' },
    { handle: '戊', access: 'read', backend: 'codex', modelId: 'm' },
    { handle: '己', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  await waitFor(() => env.claude.sent.length === 1, 'lead approval');
  env.claude.finish(env.claude.sent[0]!.handle);
  const ask = (i: number) => env.orch.sendMessage({ taskId, text: `@${seats[i]!.handle} go`, mentions: [{ seatId: seats[i]!.id, handle: seats[i]!.handle, start: 0, end: seats[i]!.handle.length + 1 }], focusSeatId: null, clientMessageId: `m${i}` });
  return { env, snap, taskId, leadId, seats, ask };
}

test('P1 member limits unchanged: 3 per backend, 4 global, extra members queue', async () => {
  const { env, taskId, seats, ask } = await fullPool();
  try {
    seats.forEach((_, i) => ask(i));
    await waitFor(() => env.claude.sent.length === 4 && env.codex.sent.length === 1, '3 claude + 1 codex');
    assert.equal(env.store.getSeat(taskId, seats[3]!.id)!.runtime, 'queued');
    assert.equal(env.store.getSeat(taskId, seats[5]!.id)!.runtime, 'queued');
  } finally { await env.cleanup(); }
});

test('P2 lead answers immediately even when the member pool is full', async () => {
  const { env, taskId, leadId, seats, ask } = await fullPool();
  try {
    seats.forEach((_, i) => ask(i));
    await waitFor(() => env.claude.sent.length === 4 && env.codex.sent.length === 1, 'pool full');
    env.orch.sendMessage({ taskId, text: '主控汇报', mentions: [], focusSeatId: null, clientMessageId: 'lp' });
    await waitFor(() => env.claude.sent.length === 5, 'lead immediate');
    assert.equal(env.store.getSeat(taskId, leadId)!.runtime, 'running');
  } finally { await env.cleanup(); }
});

test('P3 a running lead does not consume member slots', async () => {
  const { env, taskId, leadId, seats, ask } = await fullPool();
  try {
    env.orch.sendMessage({ taskId, text: '主控先答', mentions: [], focusSeatId: null, clientMessageId: 'lp' });
    await waitFor(() => env.claude.sent.length === 2, 'lead running');
    assert.equal(env.store.getSeat(taskId, leadId)!.runtime, 'running');
    seats.forEach((_, i) => ask(i));
    await waitFor(() => env.claude.sent.length === 5 && env.codex.sent.length === 1, 'lead + 3 claude members + 1 codex member');
    assert.equal(env.store.getSeat(taskId, seats[3]!.id)!.runtime, 'queued');
  } finally { await env.cleanup(); }
});

test('P4 only one lead turn per backend at a time: a second same-backend lead (other task) queues', async () => {
  const env = makeEnv({ maxGlobal: 4, maxPerBackend: 3 });
  try {
    const a = await env.orch.createTask({ title: 'A', projectDir: null, lead: lead('claude-code'), permission: 'ask' });
    const b = await env.orch.createTask({ title: 'B', projectDir: null, lead: lead('claude-code'), permission: 'ask' });
    env.orch.sendMessage({ taskId: a.task.id, text: 'A问', mentions: [], focusSeatId: null, clientMessageId: 'la' });
    await waitFor(() => env.claude.sent.length === 1, 'lead A runs');
    env.orch.sendMessage({ taskId: b.task.id, text: 'B问', mentions: [], focusSeatId: null, clientMessageId: 'lb' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(env.claude.sent.length, 1);
    assert.equal(env.store.getSeat(b.task.id, b.task.leadSeatId)!.runtime, 'queued');
  } finally { await env.cleanup(); }
});

test('P5 a lead on another backend runs concurrently with a running lead', async () => {
  const env = makeEnv({ maxGlobal: 4, maxPerBackend: 3 });
  try {
    const a = await env.orch.createTask({ title: 'A', projectDir: null, lead: lead('claude-code'), permission: 'ask' });
    const c = await env.orch.createTask({ title: 'C', projectDir: null, lead: lead('codex'), permission: 'ask' });
    env.orch.sendMessage({ taskId: a.task.id, text: 'A问', mentions: [], focusSeatId: null, clientMessageId: 'la' });
    env.orch.sendMessage({ taskId: c.task.id, text: 'C问', mentions: [], focusSeatId: null, clientMessageId: 'lc' });
    await waitFor(() => env.claude.sent.length === 1 && env.codex.sent.length === 1, 'both leads run');
    assert.equal(env.store.getSeat(c.task.id, c.task.leadSeatId)!.runtime, 'running');
  } finally { await env.cleanup(); }
});
