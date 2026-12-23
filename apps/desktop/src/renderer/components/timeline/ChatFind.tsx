import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardEvent, TaskId } from '@swarmide/shared';
import { fetchAllBoardEvents } from '../../lib/exportTask';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../../store/SwarmContext';
import { Button, Input } from '../ui';

export function ChatFind({ taskId, request, close }: { taskId: TaskId; request: number; close: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const { history } = useSwarmControllers();
  const { jumpToSeq } = useSwarmActions();
  const live = useSwarmSelector((s) => s.boardEvents);
  const [events, setEvents] = useState<BoardEvent[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(-1);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [request]);
  useEffect(() => {
    let mounted = true;
    void fetchAllBoardEvents(history.boardPage, taskId).then(
      (rows) => {
        if (mounted) setEvents(rows);
      },
      () => {
        if (mounted) setFailed(true);
      },
    );
    return () => {
      mounted = false;
    };
  }, [history, taskId]);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const liveForTask = live.filter((ev) => ev.taskId === taskId);
    return [...new Map([...(events ?? []), ...liveForTask].map((ev) => [ev.seq, ev])).values()]
      .filter((ev) => (ev.kind === 'agent_message' || ev.kind === 'user_message') && ev.body.toLowerCase().includes(q))
      .sort((a, b) => a.seq - b.seq);
  }, [events, live, query, taskId]);
  function step(delta: number) {
    if (!matches.length) return;
    const next = ((index < 0 && delta < 0 ? 0 : index) + delta + matches.length) % matches.length;
    setIndex(next);
    void jumpToSeq(taskId, matches[next]!.seq, 'chat');
  }
  return (
    <div
      data-chat-find=""
      className="flex gap-2 items-center justify-end px-4 py-1 text-xs"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          close();
        }
        if (e.key === 'Enter' && e.target === input.current) {
          e.preventDefault();
          step(e.shiftKey ? -1 : 1);
        }
      }}
    >
      <Input
        className="w-64 h-7"
        ref={input}
        aria-label="查找当前对话"
        placeholder="查找当前对话"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(-1);
        }}
      />
      <span role="status">{failed ? '历史加载失败' : !events ? '正在查找…' : index + 1 + ' / ' + matches.length}</span>
      <Button variant="ghost" size="sm" onClick={() => step(-1)}>
        上一条
      </Button>
      <Button variant="ghost" size="sm" onClick={() => step(1)}>
        下一条
      </Button>
      <Button variant="ghost" size="sm" onClick={close}>
        关闭
      </Button>
    </div>
  );
}
