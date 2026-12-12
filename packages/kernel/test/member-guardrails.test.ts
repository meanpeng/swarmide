import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackendModelList, Seat, Task } from '@swarmide/shared';
import { buildClaudeArgs, CLAUDE_DISALLOWED_TOOLS } from '../src/adapters/claude-launch';
import { createKernel } from '../src/kernel';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { defaultEffortFor, nextHigherEffort } from '../src/util/model-cost';
import { makeFakeAdapters } from './helpers/flow';

test('defaultEffortFor and nextHigherEffort select neutral lower-middle tiers without model hardcoding', () => {
  assert.equal(defaultEffortFor(['low', 'medium', 'high', 'xhigh']), 'medium');
  assert.equal(defaultEffortFor(['low', 'high']), 'low');
  assert.equal(defaultEffortFor(['high', 'xhigh']), 'high');
  assert.equal(defaultEffortFor([]), null);

  assert.equal(nextHigherEffort('low', ['low', 'medium', 'high']), 'medium');
  assert.equal(nextHigherEffort('medium', ['low', 'medium', 'high']), 'high');
  assert.equal(nextHigherEffort('high', ['low', 'medium', 'high']), null);
  assert.equal(nextHigherEffort(null, ['low', 'medium', 'high']), null);
});

test('buildClaudeArgs disallows nested subagent and conflicting built-in tools', () => {
  const base = {
    modelId: 'sonnet',
    effort: 'medium' as const,
    permission: 'auto_edit' as const,
    systemAppend: null,
    mcpServers: [],
    addDirs: [],
    nativeId: 'sess-1',
    resume: false,
  };
  const memberArgs = buildClaudeArgs({ ...base, trimUserExtensions: true });
  const idx = memberArgs.indexOf('--disallowedTools');
  assert.ok(idx >= 0);
  const disallowed = memberArgs[idx + 1]!.split(',');
  assert.ok(disallowed.includes('Agent'));
  assert.ok(disallowed.includes('Task'));
  assert.deepEqual(disallowed, [...CLAUDE_DISALLOWED_TOOLS]);
});

test('proposeStaffing fills defaultEffortFor when effort is omitted, and check_resources does not force default models', async (t) => {
  const adapters = makeFakeAdapters();
  const agyList: BackendModelList = {
    backend: 'antigravity',
    fetchedAt: Date.now(),
    error: null,
    models: [
      { modelId: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'], isDefault: false },
      { modelId: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)', efforts: [], isDefault: false },
    ],
  };
  adapters.antigravity.listModels = async () => agyList;
  const k = await createKernel({ dbPath: ':memory:', startMcp: true, adapters });
  t.after(async () => {
    await k.close();
  });

  const { task } = await k.orchestrator.createTask({
    title: '默认档位测试',
    projectDir: null,
    lead: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'medium' },
    permission: 'full_access',
  });

  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const resources = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false })) as Record<string, unknown>;
  assert.equal('recommendedDefault' in resources, false);

  const staffed = (await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rows: [
      {
        handle: '自动补中档',
        access: 'write',
        permission: 'auto_edit',
        charter: { responsibility: '实现' },
        model: { backend: 'antigravity', modelId: 'gemini-4-hydrogen' },
      },
      {
        handle: '无档保持空',
        access: 'read',
        permission: 'read_only',
        charter: { responsibility: '侦察' },
        model: { backend: 'antigravity', modelId: 'gemini-pro-orchestrator-neon' },
      },
    ],
  })) as { seats: Seat[] };
  assert.equal(staffed.seats[0]!.model.effort, 'medium');
  assert.equal(staffed.seats[1]!.model.effort, null);

  const memberPrompt = buildSystemPrompt(task as Task, k.store.tasks.getSeat(task.id, staffed.seats[0]!.id)!, null);
  assert.match(memberPrompt, /禁调内置子代理/);
});
