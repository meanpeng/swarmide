import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { extractRelativePathsFromText, scorePathOverlap } from '../src/experience/recall';
import { flush, hireSeats } from './helpers/flow';
import { experienceFixture } from './helpers/experience';

async function waitFor(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('recall helpers: relative path extraction (including root files & CJK-adjacent) & overlap scoring', () => {
  const paths = extractRelativePathsFromText(
    '请修改 packages/kernel/src/experience/service.ts 和 ./packages/kernel/src/db/，忽略 https://example.com/a/b 和 /Users/foo/bar 以及 1/2',
  );
  assert.deepEqual(paths, ['packages/kernel/src/experience/service.ts', 'packages/kernel/src/db']);

  assert.deepEqual(extractRelativePathsFromText('请检查 `README.md`'), ['README.md']);
  assert.deepEqual(extractRelativePathsFromText('请检查packages/kernel/src/file.ts'), ['packages/kernel/src/file.ts']);
  assert.deepEqual(extractRelativePathsFromText('Inspect packages/kernel/src/file.ts.'), ['packages/kernel/src/file.ts']);
  assert.deepEqual(extractRelativePathsFromText('请检查 packages/文档/说明.md'), ['packages/文档/说明.md']);
  assert.deepEqual(extractRelativePathsFromText('使用 Node.js 24 运行'), []);

  const exact = scorePathOverlap(['packages/kernel/src/db/store.ts'], ['packages/kernel/src/db/store.ts']);
  const deepPrefix = scorePathOverlap(['packages/kernel/src/db/store.ts'], ['packages/kernel/src/db']);
  const shallowPrefix = scorePathOverlap(['packages/kernel/src/db/store.ts'], ['packages/kernel']);
  const sibling = scorePathOverlap(['packages/kernel/src/db/store.ts'], ['packages/kernel/src/db/repo.ts']);
  const unrelated = scorePathOverlap(['packages/kernel/src/db/store.ts'], ['apps/desktop/src/main.ts']);

  assert.ok(exact > deepPrefix);
  assert.ok(deepPrefix > shallowPrefix);
  assert.ok(sibling > 0);
  assert.equal(unrelated, 0);
});

test('experience recall: path match priority, FTS5 fallback, session dedup, reset & explicit read counts', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-unit-', { title: '主动召回测试' });
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);

  const exactPathExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: 'SQLite WAL 事务锁定注意',
    detail: '写入长事务前先检查 WAL checkpoint 阈值。' + '示例步骤'.repeat(28) + '按需读取标记',
    paths: ['packages/kernel/src/db/store.ts'],
  });
  const dirPathExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'convention',
    title: '数据库仓库统一参数绑定',
    detail: '禁止字符串拼接 SQL，统一使用占位符。',
    paths: ['packages/kernel/src/db'],
  });
  const ftsOnlyExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'playbook',
    title: 'Electron utilityProcess 关停时序',
    detail: '避免 utilityProcess.kill 直接截断异步刷盘。',
  });
  const otherSeatExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '前端开发',
    category: 'pitfall',
    title: '其他岗位私有经验不应被召回',
    detail: '不应泄漏给内核开发。',
    paths: ['packages/kernel/src/db/store.ts'],
  });
  const expiredExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '已过期经验不应被召回',
    detail: '已过期。',
    paths: ['packages/kernel/src/db/store.ts'],
  });
  await k.orchestrator.experience.setStatus(expiredExp.id, 'expired');

  const task = k.store.tasks.getTask(taskId)!;

  // Resident guidance includes priority disclaimer
  const opening = (await k.orchestrator.experience.buildPromptSection(task, dev!)) ?? '';
  assert.match(opening, /仅作历史参考/);
  assert.match(opening, /以当前事实为准/);

  // Turn 1: path matches come first (exact > dir), FTS5 fills remaining slot up to Top 3
  const r1 = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_1',
    text: '排查 packages/kernel/src/db/store.ts 在 utilityProcess 关停时的锁冲突',
  });
  assert.ok(r1);
  assert.deepEqual(
    r1.entries.map((e) => e.id),
    [exactPathExp.id, dirPathExp.id, ftsOnlyExp.id],
  );
  assert.equal(
    r1.entries.some((e) => e.id === otherSeatExp.id || e.id === expiredExp.id),
    false,
  );
  assert.match(r1.text, /本回合主动召回的工作区经验/);
  assert.match(r1.text, /仅作历史参考.*以当前事实为准/);
  assert.match(r1.text, /写入长事务前先检查 WAL checkpoint 阈值/);
  assert.match(r1.text, /避免 utilityProcess\.kill 直接截断异步刷盘/);
  assert.doesNotMatch(r1.text, /按需读取标记/);

  // Automatic excerpts do not count as explicit reading.
  assert.equal(k.orchestrator.experience.get(exactPathExp.id).hitCount, 0);
  assert.equal(k.orchestrator.experience.get(dirPathExp.id).hitCount, 0);
  assert.equal(k.orchestrator.experience.get(ftsOnlyExp.id).hitCount, 0);
  assert.equal(k.orchestrator.experience.get(otherSeatExp.id).hitCount, 0);

  // Turn 2 in same session: already-injected entries are deduplicated (not re-injected, hit_count unchanged)
  const r2 = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_1',
    text: '再次排查 packages/kernel/src/db/store.ts 和 utilityProcess',
  });
  assert.equal(r2, null);
  assert.equal(k.orchestrator.experience.get(exactPathExp.id).hitCount, 0);

  // After session reset (clearSessionRecall), same entries can be recalled again without counting any explicit reads
  k.orchestrator.experience.clearSessionRecall('es_sess_1');
  const r3 = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_1',
    text: '重置后排查 packages/kernel/src/db/store.ts',
  });
  assert.ok(r3);
  assert.deepEqual(
    r3.entries.map((e) => e.id),
    [exactPathExp.id, dirPathExp.id],
  );
  assert.equal(k.orchestrator.experience.get(exactPathExp.id).hitCount, 0);
  assert.equal(k.orchestrator.experience.get(dirPathExp.id).hitCount, 0);

  // Regression: root file & CJK-adjacent path recall + 4-char CJK FTS5 trigram fallback
  const rootFileExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '根目录文档同步规范',
    detail: '变更对外契约后同步说明。',
    paths: ['README.md'],
  });
  const cjkAdjExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '模块入口约束',
    detail: '保持导出稳定。',
    paths: ['packages/kernel/src/file.ts'],
  });
  const cjkFtsExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '事务锁',
    detail: '上线前必须获取',
  });
  const rRoot = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_reg',
    text: '请检查 `README.md` 与请检查packages/kernel/src/file.ts',
  });
  assert.ok(rRoot);
  assert.equal(
    rRoot.entries.some((e) => e.id === rootFileExp.id),
    true,
  );
  assert.equal(
    rRoot.entries.some((e) => e.id === cjkAdjExp.id),
    true,
  );

  const rCjkFts = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_cjk_fts',
    text: '查事务锁',
  });
  assert.ok(rCjkFts);
  assert.equal(rCjkFts.entries[0]?.id, cjkFtsExp.id);

  // Regression: Unicode/CJK relative path outranks FTS-only fallback for Top 1
  const cjkPathExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '中文目录规范',
    detail: '仅通过路径关联，不重复关键字。',
    paths: ['packages/文档/说明.md'],
  });
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'playbook',
    title: 'fallbackneedle 兜底条目',
    detail: '包含 fallbackneedle 但无路径。',
  });
  const rUnicodePath = await k.orchestrator.experience.recallForTurn({
    task,
    seat: dev!,
    sessionId: 'es_sess_unicode_path',
    text: '请检查 packages/文档/说明.md 与 fallbackneedle',
    limit: 1,
  });
  assert.ok(rUnicodePath);
  assert.deepEqual(
    rUnicodePath.entries.map((e) => e.id),
    [cjkPathExp.id],
  );
});

test('experience recall: failed adapter.send does not burn dedup or record a recall; same-session retry still receives recall', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-retry-', { title: '主动召回测试' });
  const claude = adapters['claude-code'];
  const dbExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '重试保活回归条目',
    detail: '首发送达失败后重试回合仍须带入该经验正文。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  const origSend = claude.send.bind(claude);
  let attempts = 0;
  const seenRecallByAttempt: boolean[] = [];
  claude.send = async (handle, input) => {
    attempts++;
    seenRecallByAttempt.push(input.text.includes(dbExp.id) && input.text.includes('重试回合仍须带入该经验正文'));
    if (attempts === 1) throw new Error('transient send failure');
    return origSend(handle, input);
  };

  k.orchestrator.sendMessage({
    taskId,
    text: '检查 packages/kernel/src/db/store.ts',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_retry_1',
  });
  await waitFor(() => attempts === 1 && k.store.tasks.getSeat(taskId, lead.id)?.runtime === 'failed', 'first attempt failed');
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 0);

  await k.orchestrator.retrySeat(taskId, lead.id);
  await waitFor(() => attempts === 2 && claude.sent.length === 1, 'second attempt accepted on same session');
  assert.deepEqual(seenRecallByAttempt, [true, true]);
  claude.finish(claude.sent[0]!.handle);
  await waitFor(() => k.store.tasks.getSeat(taskId, lead.id)?.runtime === 'idle', 'second attempt finished');
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 1);
  await flush();
});

test('experience recall: async turn_end error after send does not burn dedup or record a recall; retry on same session still receives recall', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-async-err-', { title: '主动召回测试' });
  const claude = adapters['claude-code'];
  claude.autoFinish = false;
  const dbExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '异步拒绝重试回归',
    detail: 'ACP 异步拒绝后同会话重试仍须带入经验正文。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  k.orchestrator.sendMessage({
    taskId,
    text: '检查 packages/kernel/src/db/store.ts',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_async_err_1',
  });
  await waitFor(() => claude.sent.length === 1, 'first send accepted before async error');
  assert.match(claude.sent[0]!.input.text, new RegExp(dbExp.id));
  // Simulate async ACP rejection (stopReason: 'error') after send returned a local turnId
  claude.finish(claude.sent[0]!.handle, 'error');
  // Kernel automatically retries on the same live session handle (willRetry -> pending)
  await waitFor(() => claude.sent.length === 2, 'auto retry on same session');
  assert.equal(claude.sent[1]!.handle.sessionId, claude.sent[0]!.handle.sessionId);
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 0);
  assert.match(claude.sent[1]!.input.text, new RegExp(dbExp.id));
  assert.match(claude.sent[1]!.input.text, /ACP 异步拒绝后同会话重试仍须带入经验正文/);
  claude.finish(claude.sent[1]!.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(taskId, lead.id)?.runtime === 'idle', 'retry completed');
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 1);
  await flush();
});

test('experience recall: mid-generation error after text_delta records the recall and deduplicates same-session retry', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-mid-err-', { title: '主动召回测试' });
  const claude = adapters['claude-code'];
  claude.autoFinish = false;
  const dbExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '生成中途报错去重回归',
    detail: '模型已开始生成后报错，命中应已计入且同会话重试不再重复注入。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  k.orchestrator.sendMessage({
    taskId,
    text: '检查 packages/kernel/src/db/store.ts',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_mid_err_1',
  });
  await waitFor(() => claude.sent.length === 1, 'first send accepted');
  assert.match(claude.sent[0]!.input.text, new RegExp(dbExp.id));
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 0);

  // Model begins generating (text_delta) -> prompt has been consumed by model, commit recall immediately
  claude.text(claude.sent[0]!.handle, '开始分析...');
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 1);

  // Then the turn errors mid-generation -> auto-retry on same session handle must NOT re-inject
  claude.finish(claude.sent[0]!.handle, 'error');
  await waitFor(() => claude.sent.length === 2, 'auto retry on same session after mid-generation error');
  assert.equal(claude.sent[1]!.handle.sessionId, claude.sent[0]!.handle.sessionId);
  assert.doesNotMatch(claude.sent[1]!.input.text, new RegExp(dbExp.id));
  claude.finish(claude.sent[1]!.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(taskId, lead.id)?.runtime === 'idle', 'retry completed');
  assert.equal(k.store.execution.kernelEventsOfType(taskId, 'experience_recalled').length, 1);
  await flush();
});

test('experience recall: recall audit failure never marks an accepted delivery as failed', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-hit-err-', { title: '主动召回测试' });
  const claude = adapters['claude-code'];
  claude.autoFinish = false;
  const dbExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '计数写入故障隔离',
    detail: '统计失败不应污染已接收的投递状态。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  const append = k.store.board.appendEvent.bind(k.store.board);
  k.store.board.appendEvent = (event) => {
    if ((event.payload as { type?: string } | null)?.type === 'experience_recalled')
      throw new Error('simulated recall audit write failure');
    return append(event);
  };
  try {
    const sent = k.orchestrator.sendMessage({
      taskId,
      text: '检查 packages/kernel/src/db/store.ts',
      mentions: [],
      focusSeatId: null,
      clientMessageId: 'msg_hit_err_1',
    });
    assert.equal(sent.ok, true);
    await waitFor(() => claude.sent.length === 1, 'turn sent');
    assert.match(claude.sent[0]!.input.text, new RegExp(dbExp.id));
    claude.finish(claude.sent[0]!.handle, 'end_turn');
    await waitFor(() => k.store.tasks.getSeat(taskId, lead.id)?.runtime === 'idle', 'turn finished cleanly');
    const deliveries = k.store.board.deliveriesFor(taskId, lead.id, ['consumed']);
    assert.equal(
      deliveries.some((d) => d.seq === sent.seq),
      true,
    );
    assert.equal(k.store.board.deliveriesFor(taskId, lead.id, ['failed']).length, 0);
  } finally {
    k.store.board.appendEvent = append;
  }
  await flush();
});

test('experience recall: end-to-end injection on user_message, assign, review_request & session reset', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recall-e2e-', {
    title: '主动召回测试',
    withGit: true,
  });
  const claude = adapters['claude-code'];
  const codex = adapters.codex;
  const agy = adapters.antigravity;

  const dbExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: 'Store 变更需跑迁移测试',
    detail: '修改 packages/kernel/src/db/store.ts 时务必验证 FTS 同步。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  // 1. User message to lead triggers recall
  k.orchestrator.sendMessage({
    taskId,
    text: '请帮我看看 packages/kernel/src/db/store.ts 的查询逻辑',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_recall_1',
  });
  await waitFor(() => claude.sent.length === 1, 'lead turn 1');
  assert.match(claude.sent[0]!.input.text, new RegExp(dbExp.id));
  assert.match(claude.sent[0]!.input.text, /务必验证 FTS 同步/);
  assert.match(claude.sent[0]!.input.text, /以当前事实为准/);
  claude.finish(claude.sent[0]!.handle);
  await flush();

  // 2. Second user message in SAME session does not repeat already-recalled entry
  k.orchestrator.sendMessage({
    taskId,
    text: '顺便再检查一下 packages/kernel/src/db/store.ts',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_recall_2',
  });
  await waitFor(() => claude.sent.length === 2, 'lead turn 2');
  assert.doesNotMatch(claude.sent[1]!.input.text, new RegExp(dbExp.id));
  claude.finish(claude.sent[1]!.handle);
  await flush();

  // 3. After resetSeatSession, next user message recalls the entry again in the fresh session
  await k.orchestrator.resetSeatSession(taskId, lead.id);
  k.orchestrator.sendMessage({
    taskId,
    text: '新会话继续看 packages/kernel/src/db/store.ts',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'msg_recall_3',
  });
  await waitFor(() => claude.sent.length === 3, 'lead turn 3 after reset');
  assert.match(claude.sent[2]!.input.text, new RegExp(dbExp.id));
  claude.finish(claude.sent[2]!.handle);
  await flush();

  // 4. Assign triggers recall for worker; submit_for_review triggers recall for reviewer
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);
  const asg = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '内核开发',
    brief: '优化 packages/kernel/src/db/store.ts 的索引查询',
    checkers: ['代码审查'],
  })) as { assignmentId: string };
  await waitFor(() => codex.sent.length === 1, 'dev assign turn');
  assert.match(codex.sent[0]!.input.text, new RegExp(dbExp.id));
  codex.finish(codex.sent[0]!.handle);
  await flush();

  const wt = k.store.runtime.worktree(taskId, dev!.id)!;
  fs.writeFileSync(path.join(wt.path, 'packages/kernel/src/db/store.ts'), '// updated\n', 'utf8');
  await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: '完成 store 查询优化',
  });
  await waitFor(() => agy.sent.length === 1, 'reviewer review_request turn');
  // Reviewer receives recall from the paths of the pinned review candidate
  assert.match(agy.sent[0]!.input.text, new RegExp(dbExp.id));
  agy.finish(agy.sent[0]!.handle);
  await flush();
});

test('experience_recalled: emits once on committed recall (never on early error), wakes no seat, and enforces cross-seat board_read isolation', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-recalled-ev-', { title: '主动召回测试' });
  const codex = adapters.codex;
  codex.autoFinish = false;

  const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);

  const sharedExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '公共数据库连接规范',
    detail: '公共详情内容。',
    paths: ['packages/kernel/src/db/store.ts'],
  });
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'playbook',
    title: '内核私有排查口诀',
    detail: '仅内核开发可见的私有排查步骤。',
    paths: ['packages/kernel/src/db/store.ts'],
  });

  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '内核开发',
    brief: '检查 packages/kernel/src/db/store.ts 的连接行为',
    checkers: ['代码审查'],
  });
  await waitFor(() => codex.sent.length === 1, 'dev turn 1 sent');

  // Early error before any output must NOT emit experience_recalled
  codex.finish(codex.sent[0]!.handle, 'error');
  await waitFor(() => codex.sent.length === 2, 'dev auto-retry turn 2 sent');
  const eventsBeforeCommit = k.store.board
    .page(taskId, undefined, 50)
    .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'experience_recalled');
  assert.equal(eventsBeforeCommit.length, 0);

  // Emit text_delta then finish -> experience_recalled emitted exactly ONCE, with to=[] (no deliveries)
  codex.text(codex.sent[1]!.handle, '开始分析...');
  codex.finish(codex.sent[1]!.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev turn 2 idle');

  const recalledEvents = k.store.board
    .page(taskId, undefined, 50)
    .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'experience_recalled');
  assert.equal(recalledEvents.length, 1);
  const ev = recalledEvents[0]!;
  assert.deepEqual(ev.to, []);
  const payload = ev.payload as {
    type: string;
    seatId: string;
    seatHandle: string;
    entries: Array<{ id: string; scope: string; seatHandle: string | null; title: string; matchedBy: string }>;
  };
  assert.equal(payload.type, 'experience_recalled');
  assert.equal(payload.seatId, dev!.id);
  assert.equal(payload.seatHandle, '内核开发');
  assert.equal(payload.entries.length, 2);
  assert.equal(
    payload.entries.every((x) => x.matchedBy === 'path'),
    true,
  );

  // Cross-seat board_read isolation:
  // 1. Lead sees both shared and private seat entries
  const leadBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', { seqs: [ev.seq] })) as {
    events: Array<{ body: string; payload: { entries: Array<{ id: string }> } }>;
  };
  assert.equal(leadBoard.events[0]!.payload.entries.length, 2);
  assert.match(leadBoard.events[0]!.body, /内核私有排查口诀/);

  // 2. Owner (@内核开发) sees both entries
  const devBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'board_read', { seqs: [ev.seq] })) as {
    events: Array<{ body: string; payload: { entries: Array<{ id: string }> } }>;
  };
  assert.equal(devBoard.events[0]!.payload.entries.length, 2);

  // 3. Another member (@代码审查) sees ONLY the shared entry; private seat entry is stripped from both payload and body
  const revBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'board_read', {
    seqs: [ev.seq],
  })) as {
    events: Array<{ body: string; payload: { entries: Array<{ id: string }> } }>;
  };
  assert.deepEqual(
    revBoard.events[0]!.payload.entries.map((x) => x.id),
    [sharedExp.id],
  );
  assert.doesNotMatch(revBoard.events[0]!.body, /内核私有排查口诀/);
  assert.match(revBoard.events[0]!.body, /公共数据库连接规范/);

  // 4. Private-only recall event is completely hidden from other members
  const privateOnlyExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'playbook',
    title: '纯私有口令提示',
    detail: '匹配 PrivateOnlyNeedle 关键词。',
  });
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '内核开发',
    brief: '处理 PrivateOnlyNeedle 逻辑',
    checkers: ['代码审查'],
  });
  await waitFor(() => codex.sent.length === 3, 'dev turn 3 sent');
  codex.finish(codex.sent[2]!.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'dev turn 3 idle');

  const allRecalled = k.store.board
    .page(taskId, undefined, 50)
    .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'experience_recalled');
  assert.equal(allRecalled.length, 2);
  const privEv = allRecalled[1]!;
  assert.equal((privEv.payload as { entries: Array<{ id: string; matchedBy: string }> }).entries[0]!.id, privateOnlyExp.id);
  assert.equal((privEv.payload as { entries: Array<{ id: string; matchedBy: string }> }).entries[0]!.matchedBy, 'fts');

  const revPrivBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'board_read', {
    seqs: [privEv.seq],
  })) as {
    events: Array<unknown>;
  };
  assert.equal(revPrivBoard.events.length, 0);

  // 5. Seat rename + handle reuse: original seat (now Gamma) still sees its historical private recall,
  // while a newly hired seat reusing the old handle (内核开发) must NOT see it!
  await k.orchestrator.renameSeat(taskId, dev!.id, 'Gamma');
  const [reusedDev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const gammaBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'board_read', {
    seqs: [privEv.seq],
  })) as {
    events: Array<{ payload: { entries: Array<{ id: string }> } }>;
  };
  assert.equal(gammaBoard.events.length, 1);
  assert.equal(gammaBoard.events[0]!.payload.entries[0]!.id, privateOnlyExp.id);

  const reusedBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: reusedDev!.id, role: 'member' }, 'board_read', {
    seqs: [privEv.seq],
  })) as {
    events: Array<unknown>;
  };
  assert.equal(reusedBoard.events.length, 0);

  // 6. Summary relay on session compact/reopen must exclude UI-only experience_recalled events so private titles never leak to other seats
  const agy = adapters.antigravity;
  agy.autoFinish = false;
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '代码审查',
    brief: '首轮审查初始化会话',
    checkers: [],
  });
  await waitFor(() => agy.sent.length === 1, 'reviewer initial turn');
  agy.finish(agy.sent[0]!.handle, 'end_turn');
  await waitFor(() => k.store.tasks.getSeat(taskId, reviewer!.id)?.runtime === 'idle', 'reviewer idle');

  // Trigger summary_relay (compactSession closes session and sets summaryRelayPending)
  agy.compactMode = () => 'summary_relay';
  await k.orchestrator.compactSession(taskId, reviewer!.id);
  k.orchestrator.sendMessage({
    taskId,
    text: '@代码审查 继续检查',
    mentions: [{ seatId: reviewer!.id, handle: '代码审查', start: 0, end: 5 }],
    focusSeatId: reviewer!.id,
    clientMessageId: 'msg_relay_check_1',
  });
  await waitFor(() => agy.sent.length === 2, 'reviewer reopened with summary relay');
  assert.match(agy.sent[1]!.input.text, /摘要接力包/);
  assert.match(agy.sent[1]!.input.text, /working 测试派活 #/);
  assert.equal(agy.sent[1]!.input.text.split('继续检查').length, 2);
  assert.doesNotMatch(agy.sent[1]!.input.text, /纯私有口令提示/);
  assert.doesNotMatch(agy.sent[1]!.input.text, /内核私有排查口诀/);
  agy.finish(agy.sent[1]!.handle, 'end_turn');
  await flush();
});
