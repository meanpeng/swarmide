import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, BackendKind, BackendModelList, BoardSeq, SeatId, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { makeEnv } from './helpers/flow';

function modelList(backend: BackendKind, modelIds: string[]): BackendModelList {
  return {
    backend,
    models: modelIds.map((modelId, i) => ({
      modelId,
      label: modelId,
      efforts: ['medium'],
      isDefault: i === 0,
    })),
    fetchedAt: 1_000,
    error: null,
  };
}

function staffRow(handle: string, backend: BackendKind, modelId: string): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: '负责测试' },
    model: { backend, modelId, effort: null },
    access: 'read',
    checks: [],
  };
}

test('hiringModels RPC: default empty blacklist, persistence, normalization, and new models default enabled', async () => {
  const env = makeEnv();
  const rpc = new RpcDispatcher(env.orch);
  try {
    assert.deepEqual(await rpc.call('hiringModels/get', {}), { disabled: {} });

    const saved = await rpc.call('hiringModels/set', {
      disabled: {
        'claude-code': [' claude-sonnet-4 ', 'claude-sonnet-4', ''],
        codex: [],
        antigravity: ['gemini-2.5-flash'],
      },
    });
    assert.deepEqual(saved, {
      disabled: {
        'claude-code': ['claude-sonnet-4'],
        antigravity: ['gemini-2.5-flash'],
      },
    });
    assert.deepEqual(await rpc.call('hiringModels/get', {}), saved);

    // Clearing all disabled entries restores empty blacklist
    const cleared = await rpc.call('hiringModels/set', { disabled: {} });
    assert.deepEqual(cleared, { disabled: {} });
    assert.deepEqual(await rpc.call('hiringModels/get', {}), { disabled: {} });
  } finally {
    await env.cleanup();
  }
});

test('check_resources filters disabled models while models/list stays unfiltered; all-disabled backend returns empty models', async () => {
  const env = makeEnv();
  const rpc = new RpcDispatcher(env.orch);
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-hiring-proj-'));
  let claudeModels = ['claude-opus-4', 'claude-sonnet-4'];
  let codexModels = ['gpt-5-codex', 'gpt-5-mini'];
  let agyModels = ['gemini-3-pro', 'gemini-3-flash'];
  env.claude.listModels = async () => modelList('claude-code', claudeModels);
  env.codex.listModels = async () => modelList('codex', codexModels);
  env.agy.listModels = async () => modelList('antigravity', agyModels);

  try {
    const { task } = await env.orch.createTask({
      title: 'Hiring Models',
      projectDir: projectDir as AbsPath,
      lead: { backend: 'claude-code', modelId: 'claude-opus-4', effort: null },
      permission: 'auto_edit',
    });
    const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };

    // Default: all models returned
    const initial = (await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false })) as {
      staffingGuide: string;
      backends: { backend: BackendKind; models: { modelId: string }[] }[];
    };
    assert.match(initial.staffingGuide, /按风险、够用即可/);
    assert.deepEqual(
      initial.backends.find((b) => b.backend === 'claude-code')!.models.map((m) => m.modelId),
      ['claude-opus-4', 'claude-sonnet-4'],
    );

    // Disable one claude model and all codex models
    await rpc.call('hiringModels/set', {
      disabled: {
        'claude-code': ['claude-sonnet-4'],
        codex: ['gpt-5-codex', 'gpt-5-mini'],
      },
    });

    // Simulate a newly released model on claude-code: should be enabled by default
    claudeModels = ['claude-opus-4', 'claude-sonnet-4', 'claude-opus-5'];

    const filtered = (await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false })) as {
      backends: { backend: BackendKind; models: { modelId: string }[] }[];
    };
    assert.deepEqual(
      filtered.backends.find((b) => b.backend === 'claude-code')!.models.map((m) => m.modelId),
      ['claude-opus-4', 'claude-opus-5'],
    );
    assert.deepEqual(
      filtered.backends.find((b) => b.backend === 'codex')!.models.map((m) => m.modelId),
      [],
    );
    assert.deepEqual(
      filtered.backends.find((b) => b.backend === 'antigravity')!.models.map((m) => m.modelId),
      ['gemini-3-pro', 'gemini-3-flash'],
    );

    const query = async (args: Record<string, string>) =>
      (await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false, ...args })) as typeof filtered;
    const targeted = await query({ backend: 'claude-code', modelId: 'claude-opus-5' });
    assert.deepEqual(
      targeted.backends.map((b) => [b.backend, b.models.map((m) => m.modelId)]),
      [['claude-code', ['claude-opus-5']]],
    );
    assert.ok(JSON.stringify(targeted).length < JSON.stringify(filtered).length);
    assert.deepEqual(
      (await query({ modelId: 'gemini-3-pro' })).backends.map((b) => b.backend),
      ['antigravity'],
    );
    assert.deepEqual((await query({ backend: 'claude-code', modelId: 'claude-sonnet-4' })).backends[0]!.models, []);
    // models/list RPC for UI must still return all models unfiltered
    const uiModels = await rpc.call('models/list', {});
    assert.deepEqual(
      uiModels.find((b) => b.backend === 'codex')!.models.map((m) => m.modelId),
      ['gpt-5-codex', 'gpt-5-mini'],
    );
  } finally {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('propose_staffing & switch_model reject disabled models with available list; manual seat/setModel is unaffected', async () => {
  const env = makeEnv();
  const rpc = new RpcDispatcher(env.orch);
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-hiring-guard-'));
  env.claude.listModels = async () => modelList('claude-code', ['claude-opus-4', 'claude-sonnet-4']);
  env.codex.listModels = async () => modelList('codex', ['gpt-5-codex']);
  env.agy.listModels = async () => modelList('antigravity', ['gemini-3-pro']);

  try {
    await rpc.call('hiringModels/set', {
      disabled: {
        'claude-code': ['claude-sonnet-4'],
        codex: ['gpt-5-codex'],
      },
    });

    // User creating a task with a hiring-disabled model is allowed
    const { task } = await rpc.call('task/create', {
      title: 'Guard Test',
      projectDir: projectDir as AbsPath,
      lead: { backend: 'claude-code', modelId: 'claude-sonnet-4', effort: null },
      permission: 'auto_edit',
    });
    const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };

    // Lead propose_staffing with disabled model -> rejected with clear error + available models
    await assert.rejects(
      () =>
        env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
          rationale: '招人',
          rows: [staffRow('后端开发', 'claude-code', 'claude-sonnet-4')],
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /该模型未在设置中勾选为招聘可用/);
        assert.match(msg, /claude-opus-4/);
        assert.match(msg, /gemini-3-pro/);
        assert.doesNotMatch(msg, /gpt-5-codex/);
        return true;
      },
    );

    // Lead propose_staffing with enabled model -> succeeds
    const proposed = (await env.orch.handleMcpTool(leadCtx, 'propose_staffing', {
      rationale: '招人',
      rows: [staffRow('后端开发', 'claude-code', 'claude-opus-4')],
    })) as { proposalSeq: BoardSeq; seats: Array<{ id: SeatId }> };
    const member = proposed.seats[0]!;

    // Lead switch_model to disabled model -> rejected with clear error + available models
    await assert.rejects(
      () =>
        env.orch.handleMcpTool(leadCtx, 'switch_model', {
          seatHandle: '后端开发',
          backend: 'codex',
          modelId: 'gpt-5-codex',
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /该模型未在设置中勾选为招聘可用/);
        assert.match(msg, /claude-opus-4/);
        assert.match(msg, /gemini-3-pro/);
        return true;
      },
    );

    // Lead switch_model to enabled model -> succeeds
    const switchedByLead = (await env.orch.handleMcpTool(leadCtx, 'switch_model', {
      seatHandle: '后端开发',
      backend: 'antigravity',
      modelId: 'gemini-3-pro',
    })) as { model: { backend: BackendKind; modelId: string } };
    assert.deepEqual(switchedByLead.model, { backend: 'antigravity', modelId: 'gemini-3-pro', effort: null });

    // User manually changing model via seat/setModel RPC -> allowed even if disabled for hiring
    const switchedByUser = await rpc.call('seat/setModel', {
      taskId: task.id,
      seatId: member.id,
      model: { backend: 'codex', modelId: 'gpt-5-codex', effort: null },
    });
    assert.deepEqual(switchedByUser.model, { backend: 'codex', modelId: 'gpt-5-codex', effort: null });
  } finally {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('subscriptionTiers: saved tier appears per pool in check_resources and does not replace plan', async () => {
  const env = makeEnv();
  const rpc = new RpcDispatcher(env.orch);
  try {
    assert.deepEqual(await rpc.call('subscriptionTiers/get', {}), { tiers: {} });
    const saved = await rpc.call('subscriptionTiers/set', {
      tiers: { codex: '5X', 'claude-code': '20X', bogus: '3X' as never },
    });
    assert.deepEqual(saved, { tiers: { codex: '5X', 'claude-code': '20X' } });
    assert.deepEqual(await rpc.call('subscriptionTiers/get', {}), saved);

    const pool = env.orch.sessions;
    pool.refreshQuota = async () => [
      { backend: 'codex', group: '账号 1 · Plus', plan: 'plus', windows: [], provenance: 'reported', fetchedAt: 1 },
      { backend: 'claude-code', group: null, plan: null, windows: [], provenance: 'reported', fetchedAt: 1 },
      { backend: 'antigravity', group: 'g', plan: 'pro', windows: [], provenance: 'reported', fetchedAt: 1 },
    ];
    pool.listModels = async () => [];
    const checkResources = () => pool.mcpCheckResources('t' as never, {}, () => null);
    const res = await checkResources();
    const by = (b: string) => res.backends.find((x) => x.backend === b)?.pools[0];
    assert.equal(by('claude-code')?.tier, '20X');
    assert.equal(by('antigravity')?.tier, null);
    assert.equal(by('codex')?.plan, 'plus');
    assert.equal(by('codex')?.tier, null); // 单账号键为 codex，此例带 group 故键为 codex:账号 1
    await rpc.call('subscriptionTiers/set', { tiers: { 'codex:账号 1': '1X' } });
    assert.equal((await checkResources()).backends.find((x) => x.backend === 'codex')?.pools[0]?.tier, '1X');
  } finally {
    await env.cleanup();
  }
});

test('check_resources models carry costTier even with includeScorecards:false; unknown ids are 未知', async () => {
  const env = makeEnv();
  env.claude.listModels = async () => modelList('claude-code', ['claude-sonnet-5-5', 'claude/mystery']);
  env.codex.listModels = async () => modelList('codex', ['gpt-6.2-astra']);
  env.agy.listModels = async () => modelList('antigravity', ['gemini-4-neon']);
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-cost-proj-'));
  try {
    const { task } = await env.orch.createTask({
      title: 'Cost tier',
      projectDir: projectDir as AbsPath,
      lead: { backend: 'claude-code', modelId: 'claude-sonnet-5-5', effort: null },
      permission: 'auto_edit',
    });
    const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
    const res = (await env.orch.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeScorecards: false })) as {
      backends: { backend: BackendKind; models: { modelId: string; costTier: string; profile?: string }[] }[];
    };
    const tiers = (b: BackendKind) => res.backends.find((x) => x.backend === b)!.models.map((m) => m.costTier);
    assert.deepEqual(tiers('claude-code'), ['中', '未知']);
    assert.deepEqual(tiers('codex'), ['很高']);
    assert.deepEqual(tiers('antigravity'), ['中偏高']);
    assert.ok(res.backends.every((b) => b.models.every((m) => m.profile === undefined)));
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    await env.cleanup();
  }
});

test('check_resources keeps routed models discoverable while reducing the payload', async (t) => {
  const env = makeEnv();
  t.after(() => env.cleanup());
  const routes = ['auto', 'deepseek', 'agy-cli'].flatMap((prefix) => Array.from({ length: 10 }, (_, i) => `${prefix}/fixture-model-${i}`));
  const catalog = modelList('codex', ['gpt-6.2-sol', ...routes]);
  catalog.models[1]!.label = 'Preferred routed model';
  env.codex.listModels = async () => catalog;
  const { task } = await env.orch.createTask({
    title: 'Resource payload',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'gpt-6.2-sol', effort: null },
    permission: 'full_access',
  });
  const result = (await env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'check_resources', {
    refresh: false,
    includeRoster: true,
  })) as {
    backends: {
      backend: BackendKind;
      models: { modelId: string; label?: string; costTier: string; efforts: string[]; scorecard?: string }[];
    }[];
    activeSeats: Record<string, unknown>[];
  };
  const models = result.backends.find(({ backend }) => backend === 'codex')!.models;
  assert.deepEqual(
    models.map(({ modelId }) => modelId),
    ['gpt-6.2-sol', ...routes],
  );
  assert.equal(models[0]?.label, 'gpt-6.2-sol');
  assert.equal(models[1]?.label, 'Preferred routed model');
  assert.equal(models[2]?.label, undefined);
  assert.equal(models[2]?.costTier, '未知');
  assert.deepEqual(models[2]?.efforts, ['medium']);
  assert.ok(result.backends.every(({ models }) => models.every((model) => !('scorecard' in model))));
  for (const seat of result.activeSeats) {
    for (const key of ['ownedPaths', 'checks', 'visibleExperiences']) assert.ok(!(key in seat), key);
  }

  const previous = {
    ...result,
    activeSeats: result.activeSeats.map((seat) => ({ ...seat, ownedPaths: [], checks: [], visibleExperiences: 0 })),
    backends: result.backends.map((backend) => ({
      ...backend,
      models: backend.models.map((model) => ({ ...model, label: model.label ?? model.modelId, scorecard: '暂无执行样本' })),
    })),
  };
  const previousBytes = Buffer.byteLength(JSON.stringify(previous));
  const currentBytes = Buffer.byteLength(JSON.stringify(result));
  t.diagnostic(`check_resources: ${previousBytes} → ${currentBytes} bytes`);
  assert.ok(currentBytes <= previousBytes * 0.8);
});
