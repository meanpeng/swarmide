import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq, CommandName, RpcFrame, TaskId, TaskSnapshot } from '@swarmide/shared';
import { KernelError } from '../src/errors';
import { createKernel } from '../src/kernel';
import { missingMcpHandlers, REGISTERED_MCP_TOOL_NAMES } from '../src/mcp/registry';
import { ALL_MCP_TOOLS, toolsForSeat, type SeatToolProfile } from '../src/mcp/tools';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { parseRpcParams, RPC_COMMAND_SCHEMAS } from '../src/rpc/schemas/index';
import { draftAttachmentSchema, type RpcSchemaFor } from '../src/rpc/schemas/shared';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { memoryKernel } from './helpers/kernel';

// Measured pre-P1-1 golden baseline for `JSON.stringify(toolsForSeat(profile))`
const PRE_P1_1_TOOL_SCHEMA_BASELINE = {
  lead: { count: 38, chars: 18656, bytes: 18692 },
  writeNoReview: { count: 12, chars: 5480, bytes: 5480 },
  writeCanReview: { count: 14, chars: 7137, bytes: 7137 },
  readNoChecked: { count: 12, chars: 5990, bytes: 5990 },
  readChecked: { count: 13, chars: 6822, bytes: 6822 },
} as const;

function hasForbiddenJsonSchemaNoise(node: unknown, path = '$'): string[] {
  const issues: string[] = [];
  if (!node || typeof node !== 'object') return issues;
  if (Array.isArray(node)) {
    node.forEach((item, i) => issues.push(...hasForbiddenJsonSchemaNoise(item, `${path}[${i}]`)));
    return issues;
  }
  const obj = node as Record<string, unknown>;
  if ('$schema' in obj) issues.push(`${path}.$schema`);
  if (obj.minimum === Number.MIN_SAFE_INTEGER) issues.push(`${path}.minimum(MIN_SAFE_INTEGER)`);
  if (obj.maximum === Number.MAX_SAFE_INTEGER) issues.push(`${path}.maximum(MAX_SAFE_INTEGER)`);
  if (Array.isArray(obj.anyOf) && obj.anyOf.length === 2 && obj.anyOf.some((x) => x && typeof x === 'object' && (x as Record<string, unknown>).type === 'null')) {
    issues.push(`${path}.anyOf(nullable)`);
  }
  for (const [k, v] of Object.entries(obj)) {
    issues.push(...hasForbiddenJsonSchemaNoise(v, `${path}.${k}`));
  }
  return issues;
}

test('MCP registry consistency: 1:1 tool/handler parity, clean normalized JSON Schema, and zero budget regression vs pre-P1-1 baseline', () => {
  assert.deepEqual(missingMcpHandlers(), [], 'every MCP tool definition must have a registered handler');
  const defNames = ALL_MCP_TOOLS.map((t) => t.name).sort();
  const regNames = [...REGISTERED_MCP_TOOL_NAMES].sort();
  assert.deepEqual(regNames, defNames, 'registered MCP handlers must match ALL_MCP_TOOLS 1:1');

  for (const def of ALL_MCP_TOOLS) {
    assert.ok(def.description.trim().length > 0, `${def.name} missing description`);
    assert.ok(['any', 'lead', 'leadFullAccess'].includes(def.auth), `${def.name} invalid auth: ${String(def.auth)}`);
    assert.equal(def.leadOnly, def.auth !== 'any', `${def.name} leadOnly must match auth !== 'any'`);
    const noise = hasForbiddenJsonSchemaNoise(def.inputSchema, def.name);
    assert.deepEqual(noise, [], `${def.name} inputSchema contains unnormalized Zod JSON Schema noise: ${noise.join(', ')}`);
  }

  const leadTools = toolsForSeat({ role: 'lead' });
  assert.ok(leadTools.some(({ name }) => name === 'talent_profile_get'));
  assert.ok(!leadTools.some(({ name }) => ['submit_field_records', 'revoke_field_records', 'propose_profile_update'].includes(name)));

  const profiles: Record<keyof typeof PRE_P1_1_TOOL_SCHEMA_BASELINE, SeatToolProfile> = {
    lead: { role: 'lead' },
    writeNoReview: { role: 'member', access: 'write', canReview: false },
    writeCanReview: { role: 'member', access: 'write', canReview: true },
    readNoChecked: { role: 'member', access: 'read', canReview: true, hasCheckedAssignment: false },
    readChecked: { role: 'member', access: 'read', canReview: true, hasCheckedAssignment: true },
  };
  for (const [key, profile] of Object.entries(profiles) as Array<[keyof typeof PRE_P1_1_TOOL_SCHEMA_BASELINE, SeatToolProfile]>) {
    const tools = toolsForSeat(profile);
    const json = JSON.stringify(tools);
    const base = PRE_P1_1_TOOL_SCHEMA_BASELINE[key];
    assert.ok(tools.length <= base.count, `${key}: tool count exceeded baseline`);
    assert.ok(json.length <= base.chars, `${key}: chars ${json.length} exceeds pre-P1-1 baseline ${base.chars}`);
    assert.ok(Buffer.byteLength(json) <= base.bytes, `${key}: bytes ${Buffer.byteLength(json)} exceeds pre-P1-1 baseline ${base.bytes}`);
  }
});

test('MCP authorization negative matrix & null-optional model compatibility', async (t) => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: true, adapters: makeFakeAdapters() });
  t.after(async () => { await k.close(); });

  const t1 = await k.orchestrator.createTask({
    title: '权限矩阵一', projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
  });
  const t2 = await k.orchestrator.createTask({
    title: '权限矩阵二', projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'full_access',
  });
  const [worker, dismissedSeat] = await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '已退场', access: 'read', backend: 'antigravity', modelId: 'gemini-4' },
  ]);
  await k.orchestrator.dismissSeat(t1.task.id, dismissedSeat!.id, false);

  const workerCtx = { taskId: t1.task.id, seatId: worker!.id, role: 'member' as const };
  const spoofedLeadCtx = { taskId: t1.task.id, seatId: worker!.id, role: 'lead' as const };
  const spoofedMemberLeadCtx = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'member' as const };
  const normalLeadCtx = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const dismissedCtx = { taskId: t1.task.id, seatId: dismissedSeat!.id, role: 'member' as const };
  const crossTaskCtx = { taskId: t2.task.id, seatId: worker!.id, role: 'member' as const };

  const leadSampleArgs: Record<string, Record<string, unknown>> = {
    set_task_contract: { doneCriteria: ['ok'] },
    assign: { seatHandle: '开发', brief: 'do work' },
    dismiss: { seatHandle: '开发' },
    rename_seat: { seatHandle: '开发', newHandle: '新名' },
    check_resources: { refresh: false },
    experience_promote: { entryId: 'exp_none' },
    seat_context: { action: 'inspect' },
    sync_worktree: {},
  };

  // 1 & 2. Worker and spoofed-role worker rejected on every lead tool
  for (const [tool, args] of Object.entries(leadSampleArgs)) {
    await assert.rejects(() => k.orchestrator.handleMcpTool(workerCtx, tool, args), /lead role required/i);
    await assert.rejects(() => k.orchestrator.handleMcpTool(spoofedLeadCtx, tool, args), /lead role required/i);
    await assert.rejects(() => k.orchestrator.handleMcpTool(spoofedMemberLeadCtx, tool, args), /lead role required/i);
  }

  // 3. Non-full_access lead and worker rejected on every leadFullAccess tool
  const fullAccessTools: Array<[string, Record<string, unknown>]> = [
    ['pending_decisions', {}],
    ['resolve_decision', { gateSeq: 1, decision: 'wait' }],
    ['retry_seat', { seatHandle: '开发' }],
    ['resume_collaboration', {}],
  ];
  for (const [tool, args] of fullAccessTools) {
    await assert.rejects(() => k.orchestrator.handleMcpTool(normalLeadCtx, tool, args), /完全放行/);
    await assert.rejects(() => k.orchestrator.handleMcpTool(workerCtx, tool, args), /只有.*完全放行/);
    await assert.rejects(() => k.orchestrator.handleMcpTool(spoofedLeadCtx, tool, args), /只有.*完全放行/);
  }

  // 4. Dismissed seat rejected even on worker read tools
  await assert.rejects(() => k.orchestrator.handleMcpTool(dismissedCtx, 'board_read', {}), /no longer active/);

  // 5. Cross-task call rejected both in orchestrator and in SwarmMcpServer socket boundary
  await assert.rejects(() => k.orchestrator.handleMcpTool(crossTaskCtx, 'board_read', {}), /no longer active/);
  const grant = k.mcpServer!.issueToken(t1.task.id, worker!.id, 'member');
  const crossResp = await k.mcpServer!.handleRequest({
    id: 1, seatId: grant.seatId, token: grant.token, op: 'call_tool',
    name: 'board_read', arguments: { taskId: t2.task.id },
  });
  assert.equal(crossResp.ok, false);
  assert.equal(crossResp.error?.code, -32003);
  assert.match(crossResp.error?.message ?? '', /cross-task/);

  // 6. Unknown tool rejected cleanly
  await assert.rejects(() => k.orchestrator.handleMcpTool(normalLeadCtx, 'non_existent_tool', {}), /unknown MCP tool/);

  // 7. Model null-for-optional compatibility: optional non-nullable `null` is stripped to `undefined`
  const postRes = await k.orchestrator.handleMcpTool(workerCtx, 'board_post', {
    text: '带 null 可选字段的消息',
    silent: true,
    to: null,
    refs: null,
  }) as { seq: BoardSeq; deliveredTo: string[] };
  assert.ok(postRes.seq >= 1);
  assert.deepEqual(postRes.deliveredTo, []);

  // Invalid argument type rejected as KernelError('bad_request')
  await assert.rejects(
    () => k.orchestrator.handleMcpTool(workerCtx, 'board_post', { text: 123 as unknown as string }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
  );

  // 8. R1 Blocker #0 regression: propose_staffing & switch_model reject invalid effort before persisting
  //    so staffing/decide can never be stuck on an un-approvable pending proposal.
  await assert.rejects(
    () => k.orchestrator.handleMcpTool(normalLeadCtx, 'propose_staffing', {
      rationale: '非法 effort 招聘',
      rows: [{
        handle: '测试员',
        charter: { responsibility: '测试' },
        model: { backend: 'codex', modelId: 'gpt-5', effort: 'auto' },
        permission: 'read_only',
        access: 'read',
      }],
    }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request' && /effort/.test(err.message),
  );
  assert.equal(k.store.gates.pendingGates(t1.task.id, ['staffing_proposal']).length, 0);

  await assert.rejects(
    () => k.orchestrator.handleMcpTool(normalLeadCtx, 'switch_model', {
      seatHandle: '开发', backend: 'codex', modelId: 'gpt-5', effort: 'auto',
    }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request' && /effort/.test(err.message),
  );

  // Valid propose_staffing + staffing/decide round-trip succeeds cleanly
  const validProp = await k.orchestrator.handleMcpTool(normalLeadCtx, 'propose_staffing', {
    rationale: '合法 effort 招聘',
    rows: [{
      handle: '合法测试员',
      charter: { responsibility: '测试' },
      model: { backend: 'codex', modelId: 'gpt-5', effort: 'high' },
      permission: 'read_only',
      access: 'read',
    }],
  }) as { proposalSeq: BoardSeq };
  const propEv = k.store.board.getEvent(t1.task.id, validProp.proposalSeq)!;
  const persistedRows = (propEv.payload as { rows: unknown[] }).rows;
  const rpc = new RpcDispatcher(k.orchestrator);
  const approved = await rpc.call('staffing/decide', {
    taskId: t1.task.id, proposalSeq: validProp.proposalSeq, decision: 'approve', rows: persistedRows as never,
  });
  assert.equal(approved.seats.length, 1);

  // 9. R1 Blocker #1 regression: revise_roster recursively strips null on optional fields (e.g. dismiss: null)
  //    while preserving nullable effort: null and domain errors for patch.access / full_access.
  const reviseWithNulls = await k.orchestrator.handleMcpTool(normalLeadCtx, 'revise_roster', {
    rationale: '带 null 可选字段修订',
    changes: [{
      seat: '开发',
      patch: {
        charter: { responsibility: '更新后的核心职责', deliverables: null, ownedPaths: null },
        permission: null,
        checks: null,
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        ephemeral: null,
      },
      dismiss: null,
    }],
  }) as { gateSeq: BoardSeq; status: string };
  assert.equal(reviseWithNulls.status, 'pending');
  assert.ok(reviseWithNulls.gateSeq >= 1);

  await assert.rejects(
    () => k.orchestrator.handleMcpTool(normalLeadCtx, 'revise_roster', {
      rationale: '非法切读写',
      changes: [{ seat: '开发', patch: { access: 'read' }, dismiss: null }],
    }),
    /原位切换读写权限/,
  );
  await assert.rejects(
    () => k.orchestrator.handleMcpTool(normalLeadCtx, 'revise_roster', {
      rationale: '非法全放行',
      changes: [{ seat: '开发', patch: { permission: 'full_access' }, dismiss: null }],
    }),
    /full_access/,
  );
});

test('RPC schema type checks reject dropping an optional field from a nested interface', () => {
  const stripped = RPC_COMMAND_SCHEMAS['queue/update'].extend({
    attachments: draftAttachmentSchema.omit({ mimeType: true }).array().optional(),
  });
  type AssertNever<T extends never> = T;
  type MissingNestedField = AssertNever<RpcSchemaFor<'queue/update', typeof stripped>>;

  const attachment = { id: 'file-1', name: 'note.txt', path: '/tmp/note.txt', kind: 'file', mimeType: 'text/plain' };
  const parsed = parseRpcParams('queue/update', { taskId: 'task-1', queueId: 'queue-1', text: '', mentions: [], attachments: [attachment] });
  assert.deepEqual(parsed.attachments, [attachment]);
});

test('RPC registry completeness, Zod boundary validation, undefined-params tolerance, and synchronous task/get asOfEventSeq atomicity', async (t) => {
  const k = await memoryKernel(t);
  const rpc = new RpcDispatcher(k.orchestrator);

  // 1. 1:1 parity between RPC_COMMAND_SCHEMAS and RpcDispatcher handlers
  const schemaMethods = (Object.keys(RPC_COMMAND_SCHEMAS) as CommandName[]).sort();
  const handlerMethods = rpc.registeredMethods().sort();
  assert.deepEqual(handlerMethods, schemaMethods, 'RPC handlers and Zod schemas must match 1:1');

  // 2. Boundary validation rejects malformed params with KernelError('bad_request')
  await assert.rejects(
    () => rpc.call('task/get', { taskId: 123 as unknown as TaskId }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
  );
  await assert.rejects(
    () => rpc.call('task/create', { projectDir: null, lead: { backend: 'invalid' as never, modelId: 'm', effort: null }, permission: 'ask' }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
  );
  await assert.rejects(
    () => rpc.call('board/page', { taskId: 'tsk_1' as TaskId, limit: '50' as unknown as number }),
    (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
  );

  // 3. Optional/no-arg commands accept `undefined` cleanly (preserves legacy `p ?? {}` tolerance)
  assert.ok(Array.isArray(await rpc.call('task/list', undefined as never)));
  assert.ok(await rpc.call('permissionSettings/get', undefined as never));
  assert.ok(await rpc.call('concurrencySettings/get', undefined as never));
  assert.ok(await rpc.call('hiringModels/get', undefined as never));
  assert.ok(await rpc.call('subscriptionTiers/get', undefined as never));
  assert.ok(Array.isArray(await rpc.call('talent/list', undefined as never)));
  assert.ok(await rpc.call('talent/profiles', undefined as never));
  assert.ok(Array.isArray(await rpc.call('fieldRecord/list', undefined as never)));
  assert.ok(Array.isArray(await rpc.call('terminal/list', undefined as never)));

  // 4. Nested/optional fields like git/prCreate.draft are never silently stripped
  const parsedPr = parseRpcParams('git/prCreate', {
    projectDir: '/tmp/repo',
    title: 'PR title',
    body: 'PR body',
    base: 'main',
    draft: true,
  });
  assert.deepEqual(parsedPr, {
    projectDir: '/tmp/repo',
    title: 'PR title',
    body: 'PR body',
    base: 'main',
    draft: true,
  });

  // 5. Synchronous first-turn atomicity for task/get `asOfEventSeq` sampling:
  // Even if an event is emitted on the very next microtask after `handleFrame` starts,
  // `asOfEventSeq` MUST reflect the eventSeq captured synchronously when `getTaskSnapshot` ran.
  const created = await rpc.call('task/create', {
    title: '原子采样测试', projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask',
  });
  const frames: RpcFrame[] = [];
  const conn = rpc.attach((f) => frames.push(f));
  t.after(() => conn.detach());

  // Emit 1 event before task/get -> eventSeq becomes 1
  k.orchestrator.renameTask(created.task.id, '改名一');
  const seqBefore = frames.filter((f) => f.kind === 'evt').length;
  assert.equal(seqBefore, 1);

  // Start task/get without awaiting, then immediately emit another event synchronously right after handleFrame starts
  const reqPromise = conn.handleFrame({ kind: 'req', id: 42, method: 'task/get', params: { taskId: created.task.id } });
  k.orchestrator.renameTask(created.task.id, '改名二');
  await reqPromise;

  const res = frames.find((f) => f.kind === 'res' && f.id === 42);
  assert.ok(res && res.kind === 'res' && res.ok, 'task/get response should succeed');
  const snap = res.result as TaskSnapshot;
  // Snapshot was taken synchronously BEFORE '改名二' ran, so title is '改名一' AND asOfEventSeq === 1 (NOT 2!)
  assert.equal(snap.task.title, '改名一');
  assert.equal(snap.asOfEventSeq, 1);
  assert.equal(frames.filter((f) => f.kind === 'evt' && f.event === 'task/updated').length, 2);
});

test('RPC attach samples task/get asOfEventSeq synchronously with snapshot read across concurrent frames', async () => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: makeFakeAdapters() });
  try {
    const snap = await k.orchestrator.createTask({
      title: 'before', projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
    });
    const frames: RpcFrame[] = [];
    const conn = k.rpc.attach((f) => frames.push(f));
    try {
      // Submit task/rename and task/get synchronously in the same turn on one connection
      const p1 = conn.handleFrame({ kind: 'req', id: 1, method: 'task/rename', params: { taskId: snap.task.id, title: 'after' } });
      const p2 = conn.handleFrame({ kind: 'req', id: 2, method: 'task/get', params: { taskId: snap.task.id } });
      await Promise.all([p1, p2]);

      const evt = frames.find((f) => f.kind === 'evt' && f.event === 'task/updated');
      assert.ok(evt && evt.kind === 'evt', 'task/updated event must be emitted');
      assert.equal(evt.eventSeq, 1);

      const getRes = frames.find((f) => f.kind === 'res' && f.id === 2);
      assert.ok(getRes && getRes.kind === 'res' && getRes.ok, 'task/get response must succeed');
      const snapshot = getRes.result as TaskSnapshot;
      assert.equal(snapshot.task.title, 'after', 'snapshot reflects committed rename');
      assert.equal(snapshot.asOfEventSeq, 1, 'asOfEventSeq must cover event #1 already reflected in snapshot');
    } finally {
      conn.detach();
    }
  } finally {
    await k.close();
  }
});
