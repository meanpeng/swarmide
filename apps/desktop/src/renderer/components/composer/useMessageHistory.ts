import { useRef } from 'react';
import type { Editor } from '@tiptap/react';
import { useSwarmStoreState } from '../../store/SwarmContext';
import { draftDoc } from './drafts';

export function useMessageHistory() {
  const state = useSwarmStoreState();
  const cursor = useRef(-1);
  return {
    reset: () => {
      cursor.current = -1;
    },
    navigate: (event: KeyboardEvent, editor: Editor | null) => {
      if (!editor || event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || !['ArrowUp', 'ArrowDown'].includes(event.key))
        return false;
      const { activeTaskId, boardEvents } = state();
      if (!activeTaskId || (cursor.current < 0 && (!editor.isEmpty || event.key === 'ArrowDown'))) return false;
      const messages = boardEvents
        .filter((ev) => ev.taskId === activeTaskId && ev.kind === 'user_message' && ev.from.kind === 'user' && ev.body)
        .reverse();
      const next = cursor.current + (event.key === 'ArrowUp' ? 1 : -1);
      const message = messages[next];
      if (!message && next !== -1) return false;
      event.preventDefault();
      editor.commands.setContent(
        draftDoc({ text: message?.body ?? '', mentions: message?.kind === 'user_message' ? (message.payload?.mentions ?? []) : [] }),
        true,
      );
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      cursor.current = next;
      return true;
    },
  };
}
