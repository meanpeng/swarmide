import type { DraftMention } from '@swarmide/shared';

export interface LineCommentInput {
  authorHandle: string;
  authorSeatId: string;
  filePath: string;
  line: number;
  /** 被评论行的代码文本（不含 +/- 前缀）。 */
  lineText: string;
  comment: string;
}

/** 生成发给成员的行评论消息与对应 @ 提及（提及位于文本开头）。 */
export function buildLineCommentMessage(input: LineCommentInput): { text: string; mentions: DraftMention[] } {
  const mention = `@${input.authorHandle}`;
  const code = input.lineText.length > 200 ? `${input.lineText.slice(0, 200)}…` : input.lineText;
  const quoted = code.trim() ? `\n> ${code.replace(/\r?\n/g, ' ')}` : '';
  const text = `${mention} 对 \`${input.filePath}\` 第 ${input.line} 行的评论：${quoted}\n\n${input.comment.trim()}`;
  return {
    text,
    mentions: [{ seatId: input.authorSeatId as DraftMention['seatId'], handle: input.authorHandle, start: 0, end: mention.length }],
  };
}
