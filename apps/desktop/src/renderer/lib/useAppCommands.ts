import { useCallback } from 'react';
import { terminalDrawer } from './terminalDrawer';
import { groupTasksByWorkspace } from '../components/Sidebar';
import { getActiveSeat, useSwarmActions, useSwarmControllers, useSwarmStoreState } from '../store/SwarmContext';
import { fetchAllBoardEvents, taskExportFilename, taskToMarkdown } from './exportTask';
import type { CommandId } from './keybindings';
import { pickNextPendingTask } from './taskSeen';

function downloadText(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 全局命令执行器：快捷键与命令面板共用同一入口。 */
export function useAppCommands(): { run: (id: CommandId) => void; exportActiveTask: () => Promise<void> } {
  const actions = useSwarmActions();
  const getState = useSwarmStoreState();
  const ctl = useSwarmControllers();

  const exportActiveTask = useCallback(async () => {
    const { client, snapshot } = getState();
    if (!client || !snapshot) {
      actions.pushNotice('info', '请先打开一个任务再导出', null);
      return;
    }
    try {
      const events = await fetchAllBoardEvents(ctl.history.boardPage, snapshot.task.id);
      const md = taskToMarkdown(snapshot.task, snapshot.seats, events);
      downloadText(taskExportFilename(snapshot.task), md);
      actions.pushNotice('info', `已导出任务「${snapshot.task.title}」（${events.length} 条记录）为 Markdown`, snapshot.task.id);
    } catch (err) {
      actions.pushNotice('error', `导出失败：${err instanceof Error ? err.message : String(err)}`, null);
    }
  }, [actions, ctl, getState]);

  const run = useCallback(
    (id: CommandId) => {
      const st = getState();
      const needTask = (fn: () => void) => {
        if (!st.activeTaskId) {
          actions.pushNotice('info', '请先打开一个任务', null);
          return;
        }
        actions.setPrimaryNav('task');
        fn();
      };
      switch (id) {
        case 'palette.open':
          actions.setPaletteOpen(!st.paletteOpen);
          break;
        case 'search.open':
          actions.setSearchOpen(!st.searchOpen);
          break;
        case 'chat.find':
          needTask(() => {
            actions.setCenterTab('chat');
            window.dispatchEvent(new Event('chat-find'));
          });
          break;
        case 'terminal.toggle':
          needTask(() => terminalDrawer.toggle());
          break;
        case 'turn.stop': {
          const seat = getActiveSeat(st.snapshot, st.focusSeatId);
          if (!seat || seat.runtime !== 'running' || seat.taskId !== st.activeTaskId || st.switchingTask) return;
          actions.pushNotice('info', '正在停止 @' + seat.handle + ' 的回合', seat.taskId);
          void actions.interruptSeat(seat.id).catch(() => actions.pushNotice('error', '停止回合失败，请重试', seat.taskId));
          break;
        }
        case 'task.next':
        case 'task.prev': {
          const tasks = groupTasksByWorkspace(st.tasks).flatMap((g) => [...g.activeTasks, ...g.endedTasks]);
          const i = tasks.findIndex((t) => t.id === st.activeTaskId);
          const next = id === 'task.next' ? i + 1 : (i < 0 ? tasks.length : i) - 1;
          const task = tasks[(next + tasks.length) % tasks.length];
          if (task) {
            actions.setPrimaryNav('task');
            if (task.id !== st.activeTaskId) void actions.selectTask(task.id);
          }
          break;
        }
        case 'task.nextPending': {
          const tasks = groupTasksByWorkspace(st.tasks).flatMap((g) => [...g.activeTasks, ...g.endedTasks]);
          const target = pickNextPendingTask(tasks, st.activeTaskId, st.taskSeenById, {
            includeCurrent: st.primaryNav !== 'task' || st.centerTab !== 'chat',
          });
          if (!target) {
            actions.pushNotice('info', '没有待处理或未看的任务', null);
            break;
          }
          actions.setPrimaryNav('task');
          actions.setCenterTab('chat');
          if (target.id !== st.activeTaskId) void actions.selectTask(target.id);
          break;
        }
        case 'task.new':
          actions.setPaletteOpen(false);
          actions.startDraftTask();
          break;
        case 'task.export':
          void exportActiveTask();
          break;
        case 'view.chat':
          needTask(() => actions.setCenterTab('chat'));
          break;
        case 'view.board':
          needTask(() => actions.setCenterTab('board'));
          break;
        case 'view.diff':
          needTask(() => actions.setCenterTab('diff'));
          break;
        case 'view.files':
          needTask(() => actions.setCenterTab('files'));
          break;
        case 'view.preview':
          needTask(() => actions.setCenterTab('preview'));
          break;
        case 'panel.toggleRight':
          actions.setRightPanelOpen(!st.rightPanelOpen);
          break;
        case 'nav.settings':
          actions.setPrimaryNav('settings');
          break;
      }
    },
    [actions, getState, exportActiveTask],
  );

  return { run, exportActiveTask };
}
