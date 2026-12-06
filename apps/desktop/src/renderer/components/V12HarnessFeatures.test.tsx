import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import type { BoardEvent, CommandParams, CommandResult, TaskId, TurnId } from '@swarmide/shared';
import { createTempGitRepo } from '../test/kernelTestHarness';
import { expandActionDock } from './actionDockTestUtils';
import { bootStandardApp, makeBoardEvent, makeStaffingRow } from '../test/componentTestHelpers';

describe('V1.2 Harness core features suite', () => {
  it('# file picker attaches files & / slash command palette executes /diff', async () => {
    const repo = createTempGitRepo({ 'src/renderer/components/Composer.tsx': 'export const C = 1;\n', 'src/app.ts': 'export const a = 1;\n' });
    repo.writeFile('src/app.ts', 'export const a = 2;\n');
    const sent: CommandParams<'composer/send'>[] = [];
    const { user } = await bootStandardApp({
      projectDir: repo.repoDir, withoutPendingItems: true,
      overrideCall: async (m, p, fb) => { if (m === 'composer/send') sent.push(p as CommandParams<'composer/send'>); return fb(); },
    });

    await user.click(await screen.findByTestId('composer-editor'));
    await user.keyboard('#Composer');
    await waitFor(() => expect(screen.getByTestId('file-picker-popup')).toHaveTextContent('Composer.tsx'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByTestId('attachment-strip')).toHaveTextContent('Composer.tsx'));
    await user.keyboard('帮我重构');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.attachments?.[0]?.relativePath).toContain('Composer.tsx');

    await act(async () => { screen.getByTestId('composer-editor').focus(); });
    await user.keyboard('/di');
    const slashPopup = await screen.findByTestId('slash-command-popup');
    const diffOption = await screen.findByRole('option', { name: /^\/diff\b/, selected: true });
    expect(slashPopup).toContainElement(diffOption);
    await user.keyboard('{Enter}');
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    expect(await screen.findByTestId('git-commit-bar')).toBeInTheDocument();
  });

  it('running seat keeps Stop button and allows mid-turn Steer/Queue send', async () => {
    const { h, seed, client, user } = await bootStandardApp({ withoutPendingItems: true });
    await h.startRunningTurn(seed.taskUiId, seed.leadId, '开始执行长任务');
    const spy = vi.spyOn(client, 'call');
    await screen.findByRole('button', { name: '停止当前回合' });
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('顺便跑单测');
    expect(await screen.findByTestId('steer-mode-badge')).toBeInTheDocument();
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(spy.mock.calls.some(([m]) => m === 'composer/send')).toBe(true));
  });

  it('DiffView supports 2-click git/revert & git/commit; Timeline renders WorkLog Shell/Edit/Read cards', async () => {
    const repo = createTempGitRepo({ 'src/app.ts': 'export const a = 1;\n', 'src/other.ts': 'export const b = 1;\n' });
    repo.writeFile('src/app.ts', 'export const a = 2;\n');
    repo.writeFile('src/other.ts', 'export const b = 2;\n');
    const { client, user } = await bootStandardApp({
      projectDir: repo.repoDir, withoutPendingItems: true,
      overrideCall: async (m, params, fb, { seed }) => {
        if (m === 'board/page') {
          const page = (await fb()) as BoardEvent[];
          const taskId = (params as CommandParams<'board/page'>).taskId as TaskId;
          return [...page, makeBoardEvent({
            taskId, seq: 997, kind: 'agent_message', from: { kind: 'seat', seatId: seed.leadId },
            body: '已完成检查与修改。', fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
            payload: { steps: [
              { kind: 'tool', toolCallId: 'r1', name: 'Read', toolKind: 'read', title: '读取 App.tsx', status: 'completed' },
              { kind: 'tool', toolCallId: 'r2', name: 'Grep', toolKind: 'search', title: '检索 Composer', status: 'completed' },
              { kind: 'tool', toolCallId: 'e1', name: 'Edit', toolKind: 'edit', title: 'Edit src/app.ts', input: { file_path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' }, status: 'completed' },
              { kind: 'tool', toolCallId: 'b1', name: 'Bash', toolKind: 'execute', title: 'npm test', input: { command: 'npm test' }, output: 'All tests passed', status: 'completed' },
              { kind: 'text', text: '已完成检查与修改。' },
            ], turnEnd: { stopReason: 'end_turn', durationMs: 4000 } },
            turnId: 'lead-turn' as TurnId, createdAt: Date.now(),
          })] as CommandResult<typeof m>;
        }
        return fb();
      },
    });
    const spy = vi.spyOn(client, 'call');
    await user.click(await screen.findByTestId('turn-process-toggle'));
    expect(screen.getByTestId('read-tool-list')).toHaveTextContent('读取 App.tsx');
    expect(screen.getByTestId('tool-card-shell')).toHaveTextContent('$ npm test');
    await user.click(screen.getByTestId('tool-card-edit').querySelector('button')!);
    expect(await screen.findByTestId('code-diff-viewer')).toHaveTextContent('+const a = 2;');

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    const revBtn = await screen.findByTestId('git-revert-file-btn');
    await user.click(revBtn);
    expect(revBtn).toHaveTextContent('再点确认撤回');
    expect(spy.mock.calls.filter(([m]) => m === 'git/revert')).toHaveLength(0);
    await user.click(revBtn);
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'git/revert')).toHaveLength(1));

    await user.type(screen.getByTestId('git-commit-bar').querySelector('input')!, 'chore: polish ui');
    await user.click(screen.getByTestId('git-commit-btn'));
    await waitFor(() => expect(spy.mock.calls.filter(([m]) => m === 'git/commit')).toHaveLength(1));
  });

  it('ActionDock surfaces pending staffing and resolved staffing renders as 1-line receipt in chronological order', async () => {
    let decided = false;
    const { user } = await bootStandardApp({
      withoutPendingItems: true,
      heading: null,
      overrideCall: async (m, params, fb, { seed }) => {
        if (m === 'task/get') {
          const { pendingDecisionGates: _omit, ...legacy } = (await fb()) as CommandResult<'task/get'> & { pendingDecisionGates?: unknown };
          return legacy as CommandResult<typeof m>;
        }
        if (m === 'staffing/decide') { decided = true; return { seats: [] } as CommandResult<typeof m>; }
        if (m === 'board/page') {
          const taskId = (params as CommandParams<'board/page'>).taskId as TaskId;
          return [
            makeBoardEvent({ taskId, seq: 1, kind: 'user_message', from: { kind: 'user' }, body: '测试招聘' }),
            makeBoardEvent({ taskId, seq: 2, kind: 'gate', from: { kind: 'seat', seatId: seed.leadId }, body: '招聘计划', fromSnapshot: { handle: '主控', modelId: 'opus', backend: 'claude-code' }, payload: { type: 'staffing_proposal', status: decided ? 'rejected' : 'pending', rationale: '招聘计划', rows: [makeStaffingRow('调研员', { model: { backend: 'claude-code', modelId: 'claude-sonnet-5-5', effort: 'medium' } })] }, createdAt: 1001 }),
            makeBoardEvent({ taskId, seq: 3, kind: 'agent_message', from: { kind: 'seat', seatId: seed.leadId }, body: '我提议先招一名只读调研员，确认后开工。', fromSnapshot: { handle: '主控', modelId: 'opus', backend: 'claude-code' }, payload: { steps: [{ kind: 'text', text: '我提议先招一名只读调研员，确认后开工。' }] }, createdAt: 1002 }),
            ...(decided ? [makeBoardEvent({ taskId, seq: 4, kind: 'system', body: '用户拒绝了招聘计划 #2。', refs: [2 as never], payload: { type: 'staffing_decision', proposalSeq: 2, decision: 'reject' }, createdAt: 1003 })] : []),
          ] as CommandResult<typeof m>;
        }
        return fb();
      },
    });
    const dock = await expandActionDock();
    expect(dock).toHaveTextContent('调研员');
    const leadMsg = screen.getByText('我提议先招一名只读调研员，确认后开工。');
    const rejectBtn = Array.from(dock.querySelectorAll('button')).find((b) => b.textContent?.trim() === '拒绝' && !b.closest('[data-testid^="approval-card-"]'))!;
    await user.click(rejectBtn);

    const receipt = await screen.findByTestId('staffing-receipt-2');
    expect(receipt).toHaveTextContent('已拒绝招聘');
    expect(Boolean(leadMsg.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(receipt.querySelectorAll('select')).toHaveLength(0);
  });
});
