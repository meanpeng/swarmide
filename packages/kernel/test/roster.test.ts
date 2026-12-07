import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BackendModelList, SeatId, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { appendFieldRecordToFile, mergeLiveModels, parseRosterMarkdown, RosterSync } from '../src/roster/roster';
import { buildFieldRecord } from '../src/talent/records';

const SAMPLE_ROSTER = `# 人才库

介绍文字保留原样，绝不能被改写。

| 候选人 | 怎么招 | 推理档位 | 擅长 | 短板 |
|---|---|---|---|---|
| Gemini 4 Neon | \`add{model:"gemini-4-neon-<档位>"}\` | low / medium / high / xhigh | 前端和视觉产出丰富 | 慢 |
| Claude Opus 5.5 | \`add{model:"claude-opus-5-5-<档位>"}\`（Antigravity 里的 Claude） | low / medium / high | 长时间代理任务稳 | 比 Sonnet 慢 |
| Claude Sonnet 5.5 | \`claude --model sonnet\` | low / medium / high | 快速迭代和终端任务 | 最难问题不如 Opus |
| GPT-6.2 Astra | 看板工位转达：\`codex-run -m gpt-6.2-astra\` | low / medium / high / xhigh | 代码审查、找 bug 突出 | 报得多、偏细 |

## 来源

- 链接说明保留原样

## 实测记录

<!-- 注释必须原样保留 -->

- 2026-12-03 | 命令行记账工具 | 代码审查 | gpt-6.2-astra（high） | 抓真 bug 准
`;

test('roster.md parser + live model merge + lossless field record write-back on temp copy', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-roster-test-'));
  const rosterCopy = path.join(tmpDir, 'roster.md');
  fs.writeFileSync(rosterCopy, SAMPLE_ROSTER, 'utf8');

  const store = new Store(':memory:');
  try {
    // 1. Parse candidate table & existing field records
    const parsed = parseRosterMarkdown(SAMPLE_ROSTER);
    assert.equal(parsed.candidates.length, 4);
    assert.equal(parsed.fieldRecords.length, 1);

    const neon = parsed.candidates.find((c) => c.name === 'Gemini 4 Neon')!;
    assert.equal(neon.model.backend, 'antigravity');
    assert.equal(neon.model.modelId, 'gemini-4-neon');
    assert.equal(neon.model.effort, 'high');

    const astra = parsed.candidates.find((c) => c.name === 'GPT-6.2 Astra')!;
    assert.equal(astra.model.backend, 'codex');
    assert.equal(astra.model.modelId, 'gpt-6.2-astra');

    // 2. Merge live model lists -> marks missing model unavailable
    const live: BackendModelList[] = [
      {
        backend: 'antigravity',
        models: [{ modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', efforts: ['high'], isDefault: true }],
        fetchedAt: 1000,
        error: null,
      },
      {
        backend: 'codex',
        models: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['high'], isDefault: false }],
        fetchedAt: 1000,
        error: null,
      },
    ];
    const merged = mergeLiveModels(parsed.candidates, live);
    assert.equal(merged.find((c) => c.name === 'Gemini 4 Neon')!.available, true);
    assert.equal(merged.find((c) => c.name === 'Claude Opus 5.5')!.available, false);
    assert.equal(merged.find((c) => c.name === 'GPT-6.2 Astra')!.available, true);

    // 3. RosterSync drafts objective field record and writes back ONLY on confirmFieldRecord
    const sync = new RosterSync(store, { rosterPath: rosterCopy, now: () => Date.UTC(2026, 11, 4, 12, 0, 0) });
    sync.syncFromFile(live);

    const taskId = 'tsk_r1' as TaskId;
    const leadId = 'seat_l1' as SeatId;
    const reviewerId = 'seat_rev1' as SeatId;
    const astraCand = store.talent.candidates().find((c) => c.name === 'GPT-6.2 Astra')!;

    store.tx(() => {
      store.tasks.insertTask({
        id: taskId,
        title: 'SwarmIDE 内核开发',
        projectId: null,
        projectDir: null,
        status: 'active',
        leadSeatId: leadId,
        createdAt: Date.UTC(2026, 11, 4, 11, 30, 0),
        updatedAt: Date.UTC(2026, 11, 4, 11, 30, 0),
      });
      store.tasks.insertSeat({
        id: leadId,
        taskId,
        handle: '主控',
        role: 'lead',
        charter: emptyCharter(),
        model: { backend: 'claude-code', modelId: 'sonnet', effort: 'high' },
        permission: 'ask',
        access: 'write',
        lifecycle: 'active',
        runtime: 'idle',
        checks: [],
        candidateId: null,
        currentSessionId: null,
        worktree: null,
        lastReadSeq: null,
        statusReason: null,
        createdAt: Date.UTC(2026, 11, 4, 11, 30, 0),
        dismissedAt: null,
      });
      store.tasks.insertSeat({
        id: reviewerId,
        taskId,
        handle: '审查官',
        role: 'member',
        charter: emptyCharter(),
        model: astraCand.model,
        permission: 'read_only',
        access: 'read',
        lifecycle: 'active',
        runtime: 'idle',
        checks: [],
        candidateId: astraCand.id,
        currentSessionId: null,
        worktree: null,
        lastReadSeq: null,
        statusReason: null,
        createdAt: Date.UTC(2026, 11, 4, 11, 45, 0),
        dismissedAt: null,
      });
    });

    const draftRecord = buildFieldRecord(store, {
      task: store.tasks.getTask(taskId)!,
      seat: store.tasks.getSeat(taskId, reviewerId)!,
      summary: '初稿评价',
      evaluator: 'lead',
      status: 'draft',
      now: Date.UTC(2026, 11, 4, 12, 0, 0),
    });
    store.talent.insertFieldRecord(draftRecord);
    const draft = store.talent.fieldRecord(draftRecord.id)!;
    assert.equal(draft.confirmedByUser, false);
    assert.equal(draft.metrics.wallMinutes, 15);
    // File MUST NOT be touched before confirmation
    assert.equal(fs.readFileSync(rosterCopy, 'utf8'), SAMPLE_ROSTER);

    const confirmed = sync.confirmFieldRecord(draft.id, { summary: '第 1 轮抓出 2 个真实并发 bug' });
    assert.equal(confirmed.confirmedByUser, true);
    assert.equal(confirmed.summary, '第 1 轮抓出 2 个真实并发 bug');

    const after = fs.readFileSync(rosterCopy, 'utf8');
    // Lossless guarantee: original text is an exact prefix, and kernel writes only inside its managed blocks
    assert.ok(after.startsWith(SAMPLE_ROSTER), 'original roster.md content must be preserved byte-for-byte');
    assert.ok(after.includes('<!-- swarmide:managed:profiles:start -->'));
    assert.ok(after.includes('<!-- swarmide:managed:records:start -->'));
    assert.ok(after.includes('gpt-6.2-astra（high） | 第 1 轮抓出 2 个真实并发 bug'));
    // Global mirror uses generalized task label instead of exposing raw task title
    assert.ok(!after.includes('SwarmIDE 内核开发'));
    assert.ok(confirmed.taskLabel && after.includes(confirmed.taskLabel));

    // Appending when another heading follows `## 实测记录` inserts before next heading
    const altFile = path.join(tmpDir, 'alt.md');
    fs.writeFileSync(altFile, '# 标题\n\n## 实测记录\n\n- old\n\n## 附录\n保留\n', 'utf8');
    appendFieldRecordToFile(altFile, {
      date: '2026-12-04',
      taskTitle: 'T',
      seatHandle: 'S',
      modelLabel: 'M',
      summary: 'OK',
    });
    const altAfter = fs.readFileSync(altFile, 'utf8');
    assert.ok(altAfter.indexOf('- 2026-12-04 | T | S | M | OK') < altAfter.indexOf('## 附录'));
    assert.ok(altAfter.includes('## 附录\n保留\n'));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
