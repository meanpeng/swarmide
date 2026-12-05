import type { ComposerRoute, DraftMention, MentionCandidate, SeatId } from '@swarmide/shared';

export interface SerializedDraft {
  text: string;
  mentions: DraftMention[];
}

export interface TipTapNodeLike {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapNodeLike[];
}

export function extractDraftFromDoc(doc: TipTapNodeLike): SerializedDraft {
  let text = '';
  const mentions: DraftMention[] = [];
  (doc.content ?? []).forEach((block, blockIdx) => {
    if (blockIdx > 0) text += '\n';
    for (const node of block.content ?? []) {
      if (node.type === 'text' && typeof node.text === 'string') {
        text += node.text;
      } else if (node.type === 'hardBreak') {
        text += '\n';
      } else if (node.type === 'mention' && node.attrs) {
        const seatId = String(node.attrs.id ?? '') as SeatId;
        const handle = String(node.attrs.label ?? '');
        const start = text.length;
        text += `@${handle}`;
        if (seatId && handle) mentions.push({ seatId, handle, start, end: text.length });
      }
    }
  });
  return { text, mentions };
}

export function computeLocalRoute(text: string, mentions: DraftMention[], focusSeatId: SeatId | null): ComposerRoute {
  if (mentions.length === 0) {
    return focusSeatId ? { mode: 'focus', seatId: focusSeatId } : { mode: 'lead', mentions: [] };
  }
  if (mentions.length === 1 && text.slice(0, mentions[0]!.start).trim().length === 0) {
    return { mode: 'direct', seatId: mentions[0]!.seatId };
  }
  const uniqueIds: SeatId[] = [];
  for (const m of mentions) if (!uniqueIds.includes(m.seatId)) uniqueIds.push(m.seatId);
  return { mode: 'lead', mentions: uniqueIds };
}

export function describeRoute(
  route: ComposerRoute | null,
  seatHandleLookup: (seatId: SeatId) => string | null,
): {
  kind: 'direct' | 'lead_orchestrate' | 'lead_default' | 'focus' | 'invalid';
  label: string;
  targetHandle?: string;
  mentionCount?: number;
} {
  if (!route) return { kind: 'invalid', label: '包含失效 @ 职位，无法发送' };
  if (route.mode === 'direct') {
    const handle = seatHandleLookup(route.seatId) ?? route.seatId;
    return { kind: 'direct', label: `直达 → @${handle}`, targetHandle: handle };
  }
  if (route.mode === 'focus') {
    const handle = seatHandleLookup(route.seatId) ?? route.seatId;
    return { kind: 'focus', label: `聚焦直达 → @${handle}`, targetHandle: handle };
  }
  if (route.mentions.length > 0) {
    return { kind: 'lead_orchestrate', label: `主控编排（涉及 ${route.mentions.length} 个已雇佣职位）`, mentionCount: route.mentions.length };
  }
  return { kind: 'lead_default', label: '发给主控' };
}

export function filterMentionCandidates(candidates: MentionCandidate[], query: string): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates;
  return candidates.filter(
    (c) => c.handle.toLowerCase().includes(q) || c.modelId.toLowerCase().includes(q) || c.backend.toLowerCase().includes(q),
  );
}

export function matchMentionTrigger(textBeforeCaret: string): { atIndex: number; query: string } | null {
  const m = /(?:^|[^A-Za-z0-9._%+-])@([^\s@\uFFFC]*)$/.exec(textBeforeCaret);
  if (!m) return null;
  const atIndex = textBeforeCaret.lastIndexOf('@');
  return atIndex >= 0 ? { atIndex, query: m[1] ?? '' } : null;
}

export function matchFileTrigger(textBeforeCaret: string): { hashIndex: number; query: string } | null {
  const m = /(?:^|\s)#([^\s#\uFFFC]*)$/.exec(textBeforeCaret);
  if (!m) return null;
  const hashIndex = textBeforeCaret.lastIndexOf('#');
  return hashIndex >= 0 ? { hashIndex, query: m[1] ?? '' } : null;
}

export function matchSlashTrigger(fullTextBeforeCaret: string): { slashIndex: number; query: string } | null {
  const m = /^\/([^\s/\uFFFC]*)$/.exec(fullTextBeforeCaret);
  return m ? { slashIndex: 0, query: m[1] ?? '' } : null;
}
