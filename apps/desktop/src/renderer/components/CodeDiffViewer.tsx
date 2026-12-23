import React, { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { SeatAvatar } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { highlightCode, useHighlightLanguage } from './highlight';
import { errorMessage } from './shared';

export interface DiffLineNote {
  line: number;
  text: string;
  detail?: string;
  /** Who raised it. */
  author?: string;
  /** The note the user jumped to: it scrolls into view. */
  focused?: boolean;
}

export interface CodeDiffViewerProps {
  ignoreWhitespace?: boolean;
  finding?: boolean;
  draft?: { comment: Comment | null; setComment: (value: Comment | null) => void; workspace: boolean };
  filePath: string;
  unifiedDiff?: string | null;
  oldContent?: string;
  newContent?: string;
  diffStyle?: 'unified' | 'split';
  className?: string;
  lineNotes?: DiffLineNote[];
  onLineComment?: (c: { line: number; lineText: string; comment: string }) => Promise<void> | void;
}

interface Comment {
  line: number;
  lineText: string;
  text: string;
}
const DraftContext = React.createContext<CodeDiffViewerProps['draft']>(undefined);
interface DiffRow {
  kind: 'meta' | 'hunk' | 'ctx' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  prefix: string;
  text: string;
}

interface SplitPair {
  left?: DiffRow;
  right?: DiffRow;
  full?: DiffRow;
}

const MAX_INITIAL_ROWS = 600;
const NOTE_EXPAND_PADDING = 40;
const MAX_MYERS_D = 600;

const mkRow = (kind: DiffRow['kind'], oldLine: number | null, newLine: number | null, prefix: string, text: string): DiffRow => ({
  kind,
  oldLine,
  newLine,
  prefix,
  text,
});

function parseUnifiedDiff(raw: string): DiffRow[] {
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  return raw.split('\n').map((line) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]) - 1;
      newLine = Number(hunk[2]) - 1;
      inHunk = true;
      return mkRow('hunk', null, null, '', line);
    }
    if (line.startsWith('diff --git ') || (!inHunk && (line.startsWith('---') || line.startsWith('+++')))) {
      inHunk = false;
      return mkRow('meta', null, null, '', line);
    }
    if (inHunk && line.startsWith('+')) {
      return mkRow('add', null, ++newLine, '+', line.slice(1));
    }
    if (inHunk && line.startsWith('-')) {
      return mkRow('del', ++oldLine, null, '-', line.slice(1));
    }
    if (inHunk && line.startsWith(' ')) {
      return mkRow('ctx', ++oldLine, ++newLine, ' ', line.slice(1));
    }
    return mkRow('meta', null, null, '', line);
  });
}

function diffByAnchors(oldLines: string[], newLines: string[], start: number, endOld: number, endNew: number): DiffRow[] {
  const newPos = new Map<string, number>();
  for (let j = start; j <= endNew; j++) {
    newPos.set(newLines[j]!, newPos.has(newLines[j]!) ? -1 : j);
  }
  const rows: DiffRow[] = [];
  let oi = start;
  let nj = start;
  for (let i = start; i <= endOld; i++) {
    const matchJ = newPos.get(oldLines[i]!);
    if (matchJ !== undefined && matchJ >= nj) {
      while (oi < i) rows.push(mkRow('del', oi + 1, null, '-', oldLines[oi++]!));
      while (nj < matchJ) rows.push(mkRow('add', null, nj + 1, '+', newLines[nj++]!));
      rows.push(mkRow('ctx', oi + 1, nj + 1, ' ', oldLines[oi]!));
      oi++;
      nj++;
    }
  }
  while (oi <= endOld) rows.push(mkRow('del', oi + 1, null, '-', oldLines[oi++]!));
  while (nj <= endNew) rows.push(mkRow('add', null, nj + 1, '+', newLines[nj++]!));
  return rows;
}

function diffMiddleMyers(oldLines: string[], newLines: string[], start: number, endOld: number, endNew: number): DiffRow[] {
  const m = endOld - start + 1,
    n = endNew - start + 1;
  if (m <= 0) return Array.from({ length: Math.max(0, n) }, (_, k) => mkRow('add', null, start + k + 1, '+', newLines[start + k]!));
  if (n <= 0) return Array.from({ length: m }, (_, k) => mkRow('del', start + k + 1, null, '-', oldLines[start + k]!));

  const maxD = Math.min(MAX_MYERS_D, m + n);
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[maxD + k - 1]! < v[maxD + k + 1]!) ? v[maxD + k + 1]! : v[maxD + k - 1]! + 1;
      let y = x - k;
      while (x < m && y < n && oldLines[start + x] === newLines[start + y]) {
        x++;
        y++;
      }
      v[maxD + k] = x;
      if (x >= m && y >= n) {
        const rev: DiffRow[] = [];
        let cx = m,
          cy = n;
        for (let step = d; step > 0; step--) {
          const prev = trace[step]!;
          const ck = cx - cy;
          const prevK = ck === -step || (ck !== step && prev[maxD + ck - 1]! < prev[maxD + ck + 1]!) ? ck + 1 : ck - 1;
          const prevX = prev[maxD + prevK]!,
            prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            cx--;
            cy--;
            rev.push(mkRow('ctx', start + cx + 1, start + cy + 1, ' ', oldLines[start + cx]!));
          }
          if (cx === prevX) {
            cy--;
            rev.push(mkRow('add', null, start + cy + 1, '+', newLines[start + cy]!));
          } else {
            cx--;
            rev.push(mkRow('del', start + cx + 1, null, '-', oldLines[start + cx]!));
          }
        }
        while (cx > 0 && cy > 0) {
          cx--;
          cy--;
          rev.push(mkRow('ctx', start + cx + 1, start + cy + 1, ' ', oldLines[start + cx]!));
        }
        return rev.reverse();
      }
    }
  }
  return diffByAnchors(oldLines, newLines, start, endOld, endNew);
}

function buildContentDiff(oldContent: string, newContent: string): DiffRow[] {
  const oldLines = oldContent.split('\n'),
    newLines = newContent.split('\n');
  let start = 0,
    endOld = oldLines.length - 1,
    endNew = newLines.length - 1;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld--;
    endNew--;
  }
  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i++) rows.push(mkRow('ctx', i + 1, i + 1, ' ', oldLines[i]!));
  rows.push(...diffMiddleMyers(oldLines, newLines, start, endOld, endNew));
  for (let i = endOld + 1, j = endNew + 1; i < oldLines.length; i++, j++) rows.push(mkRow('ctx', i + 1, j + 1, ' ', oldLines[i]!));
  return rows;
}

function toSplitPairs(rows: DiffRow[]): SplitPair[] {
  const pairs: SplitPair[] = [];
  for (let i = 0; i < rows.length;) {
    const r = rows[i]!;
    if (r.kind === 'meta' || r.kind === 'hunk') {
      pairs.push({ full: r });
      i++;
    } else if (r.kind === 'ctx') {
      pairs.push({ left: r, right: r });
      i++;
    } else {
      const dels: DiffRow[] = [],
        adds: DiffRow[] = [];
      while (i < rows.length && rows[i]!.kind === 'del') dels.push(rows[i++]!);
      while (i < rows.length && rows[i]!.kind === 'add') adds.push(rows[i++]!);
      for (let k = 0, len = Math.max(dels.length, adds.length); k < len; k++) pairs.push({ left: dels[k], right: adds[k] });
    }
  }
  return pairs;
}

const ROW_CLASS: Record<DiffRow['kind'], string> = {
  meta: 'text-muted-foreground bg-surface',
  hunk: 'bg-info-subtle text-info-subtle-foreground',
  ctx: 'text-foreground',
  add: 'bg-success-subtle text-success-subtle-foreground',
  del: 'bg-destructive-subtle text-destructive-subtle-foreground',
};
const NOTE_RING = 'outline outline-1 -outline-offset-1 outline-warning/60';

function NoteBox({ note }: { note: DiffLineNote }) {
  const ref = useRef<HTMLDivElement>(null);
  const focused = note.focused === true;
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [focused, note.line]);
  return (
    <div
      ref={ref}
      data-testid={`diff-line-note-${note.line}`}
      className="my-2 ml-[84px] mr-4 flex max-w-[680px] gap-2.5 whitespace-normal rounded-xl bg-muted px-3 py-2.5 font-sans text-ui text-foreground"
    >
      {note.author && <SeatAvatar handle={note.author} size={20} />}
      <div className="min-w-0 flex-1 break-words">
        <div>
          {note.author && <span className="font-medium">{note.author}</span>}
          <span className={cn('text-xs text-destructive-subtle-foreground', note.author && 'ml-2')}>审查阻断</span>
        </div>
        <MarkdownContent content={note.text} inline />
        {note.detail && (
          <div className="mt-1 text-xs text-muted-foreground">
            <span>复现：</span>
            <MarkdownContent content={note.detail} inline />
          </div>
        )}
      </div>
    </div>
  );
}

function CommentBox({
  line,
  lineText,
  onSubmit,
  onCancel,
}: {
  line: number;
  lineText: string;
  onSubmit: (c: { line: number; lineText: string; comment: string }) => Promise<void> | void;
  onCancel: () => void;
}) {
  const draft = React.useContext(DraftContext);
  const [local, setLocal] = useState('');
  const text = draft?.comment?.text ?? local;
  const setText = (value: string) => (draft ? draft.setComment({ line, lineText, text: value }) : setLocal(value));
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setErr(null);
    try {
      await onSubmit({ line, lineText, comment: text });
      onCancel();
    } catch (e) {
      setErr(errorMessage(e));
      setSending(false);
    }
  };
  return (
    <div data-testid={`diff-comment-box-${line}`} className="my-1 mx-2 whitespace-normal rounded-md bg-info-subtle p-2 font-sans text-xs">
      <div className="mb-1 text-muted-foreground">
        评论第 {line} 行，{draft?.workspace ? '将加入输入框' : '将发送给负责该交付的成员'}
      </div>
      <textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label={`第 ${line} 行评论`}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            onCancel();
          }
        }}
        rows={3}
        className="w-full resize-y rounded border border-border bg-background p-1.5 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
        disabled={sending}
        placeholder="写下修改意见…（⌘/Ctrl+Enter 确认）"
      />
      {err && (
        <div role="alert" className="mt-1 text-destructive-subtle-foreground">
          发送失败：{err}
        </div>
      )}
      <div className="mt-1.5 flex justify-end gap-1.5">
        <button type="button" onClick={onCancel} className="rounded px-2 py-0.5 text-muted-foreground hover:bg-accent">
          取消
        </button>
        <button
          type="button"
          disabled={!text.trim() || sending}
          onClick={() => void submit()}
          data-testid="diff-comment-send"
          className="rounded bg-primary px-2 py-0.5 text-primary-foreground disabled:opacity-50"
        >
          {sending ? '发送中…' : draft?.workspace ? '加入输入框' : '发送给成员'}
        </button>
      </div>
    </div>
  );
}

function CommentTrigger({ line, onOpen }: { line: number; onOpen: (line: number) => void }) {
  return (
    <button
      type="button"
      aria-label={`评论第 ${line} 行`}
      data-testid={`diff-comment-btn-${line}`}
      onClick={() => onOpen(line)}
      className="absolute left-0 top-0 hidden size-4 items-center justify-center rounded bg-primary text-xs leading-none text-primary-foreground group-hover/row:flex"
    >
      +
    </button>
  );
}

function CodeText({ text, lang }: { text: string; lang: string | null }) {
  const html = useMemo(() => (lang && text.length <= 800 ? highlightCode(text, lang) : null), [text, lang]);
  return html ? <span dangerouslySetInnerHTML={{ __html: html }} /> : <span>{text}</span>;
}

function SplitCell({
  row,
  lineNo,
  lang,
  ring = '',
  dataNewLine,
}: {
  row?: DiffRow;
  lineNo: number | null | undefined;
  lang: string | null;
  ring?: string;
  dataNewLine?: number;
}) {
  return (
    <div
      data-new-line={dataNewLine}
      data-diff-kind={row?.kind}
      className={`flex min-w-0 whitespace-pre-wrap break-all px-2 ${row ? ROW_CLASS[row.kind] : 'bg-surface'} ${ring}`}
    >
      <span className="w-9 shrink-0 select-none pr-2 text-right text-xs text-muted-foreground">{lineNo ?? ''}</span>
      <span className="w-3 shrink-0 select-none opacity-70">{row?.prefix ?? ''}</span>
      <span data-diff-text className="min-w-0 flex-1">
        {row && <CodeText text={row.text} lang={lang} />}
      </span>
    </div>
  );
}

function RowExtras({
  row,
  notes,
  commentLine,
  onLineComment,
  onCloseComment,
}: {
  row?: DiffRow;
  notes: DiffLineNote[];
  commentLine: number | null;
  onLineComment?: CodeDiffViewerProps['onLineComment'];
  onCloseComment: () => void;
}) {
  return (
    <>
      {onLineComment && row && row.newLine != null && commentLine === row.newLine && (
        <CommentBox line={row.newLine} lineText={row.text} onSubmit={onLineComment} onCancel={onCloseComment} />
      )}
      {notes.map((n, i) => (
        <NoteBox key={i} note={n} />
      ))}
    </>
  );
}

export const CodeDiffViewer = React.memo(function CodeDiffViewer({
  ignoreWhitespace,
  finding,
  draft,
  filePath,
  unifiedDiff,
  oldContent,
  newContent,
  diffStyle = 'unified',
  className = '',
  lineNotes = [],
  onLineComment,
}: CodeDiffViewerProps) {
  const [expanded, setExpanded] = useState(false);
  const [localLine, setLocalLine] = useState<number | null>(null);
  const contentKey = `${filePath}\0${unifiedDiff ?? ''}`;
  const [seenKey, setSeenKey] = useState(contentKey);
  if (seenKey !== contentKey) {
    setSeenKey(contentKey);
    setLocalLine(null);
  }
  const lang = useHighlightLanguage(filePath);

  const raw = useMemo(() => {
    if (oldContent !== undefined && newContent !== undefined) return buildContentDiff(oldContent, newContent);
    return unifiedDiff ? parseUnifiedDiff(unifiedDiff) : null;
  }, [oldContent, newContent, unifiedDiff]);

  const rows = useMemo(() => {
    if (!raw || !ignoreWhitespace) return raw;
    return toSplitPairs(raw).flatMap(({ left, right, full }) => {
      if (full) return [full];
      if (left && right && left.text.replace(/\s/g, '') === right.text.replace(/\s/g, ''))
        return [mkRow('ctx', left.oldLine, right.newLine, ' ', right.text)];
      return [...(left ? [left] : []), ...(right ? [right] : [])];
    });
  }, [raw, ignoreWhitespace]);
  const requestedLine = draft ? (draft.comment?.line ?? null) : localLine;
  const staleLine = draft?.comment && !rows?.some((r) => r.newLine === draft.comment?.line && r.text === draft.comment.lineText);
  const commentLine = staleLine ? null : requestedLine;
  const setCommentLine = (line: number | null) => {
    if (!draft) return setLocalLine(line);
    const row = rows?.find((r) => r.newLine === line);
    if (line !== null && draft.comment?.text && line !== commentLine) return;
    if (line === null) draft.setComment(null);
    else if (row && line !== commentLine) draft.setComment({ line, lineText: row.text, text: '' });
  };

  const notesByLine = useMemo(() => {
    const map = new Map<number, DiffLineNote[]>();
    for (const n of lineNotes) {
      const list = map.get(n.line) ?? [];
      list.push(n);
      map.set(n.line, list);
    }
    return map;
  }, [lineNotes]);

  const visibleRows = useMemo(() => {
    if (!rows) return [];
    if (finding || expanded || rows.length <= MAX_INITIAL_ROWS) return rows;
    let limit = Math.max(MAX_INITIAL_ROWS, commentLine ? rows.findIndex((r) => r.newLine === commentLine) + 1 : 0);
    if (notesByLine.size > 0) {
      for (let i = MAX_INITIAL_ROWS; i < rows.length; i++) {
        const nl = rows[i]!.newLine;
        if (nl != null && notesByLine.has(nl)) limit = Math.max(limit, Math.min(rows.length, i + NOTE_EXPAND_PADDING));
      }
    }
    return limit >= rows.length ? rows : rows.slice(0, limit);
  }, [rows, expanded, notesByLine, finding, commentLine]);

  const splitPairs = useMemo(() => (diffStyle === 'split' ? toSplitPairs(visibleRows) : []), [diffStyle, visibleRows]);

  if (!rows) return null;
  const hiddenCount = rows.length - visibleRows.length;
  const closeComment = () => setCommentLine(null);

  return (
    <DraftContext.Provider value={draft}>
      <div className={`overflow-x-auto bg-background py-2 font-mono text-xs leading-relaxed ${className}`} data-testid="code-diff-viewer">
        {staleLine && draft?.comment && onLineComment && (
          <>
            <p>原行已变更，以下评论引用刷新前的代码</p>
            <CommentBox line={draft.comment.line} lineText={draft.comment.lineText} onSubmit={onLineComment} onCancel={closeComment} />
          </>
        )}
        {diffStyle === 'split' ? (
          <div className="min-w-full">
            {splitPairs.map((pair, idx) => {
              if (pair.full)
                return (
                  <div data-diff-text key={idx} className={`whitespace-pre px-3 py-0.5 ${ROW_CLASS[pair.full.kind]}`}>
                    {pair.full.text}
                  </div>
                );
              const rNotes = pair.right?.newLine != null ? (notesByLine.get(pair.right.newLine) ?? []) : [];
              return (
                <React.Fragment key={idx}>
                  <div className="grid grid-cols-2 divide-x divide-border/60">
                    <SplitCell row={pair.left} lineNo={pair.left?.oldLine} lang={lang} />
                    <div className="group/row relative min-w-0">
                      {onLineComment && pair.right && pair.right.newLine != null && pair.right.kind !== 'del' && (
                        <CommentTrigger line={pair.right.newLine} onOpen={setCommentLine} />
                      )}
                      <SplitCell
                        row={pair.right}
                        lineNo={pair.right?.newLine}
                        lang={lang}
                        ring={rNotes.length ? NOTE_RING : ''}
                        dataNewLine={pair.right?.newLine ?? undefined}
                      />
                    </div>
                  </div>
                  <RowExtras
                    row={pair.right}
                    notes={rNotes}
                    commentLine={commentLine}
                    onLineComment={onLineComment}
                    onCloseComment={closeComment}
                  />
                </React.Fragment>
              );
            })}
          </div>
        ) : (
          visibleRows.map((row, idx) => {
            const rNotes = row.newLine != null ? (notesByLine.get(row.newLine) ?? []) : [];
            return (
              <React.Fragment key={idx}>
                <div
                  data-new-line={row.newLine ?? undefined}
                  data-diff-kind={row.kind}
                  className={`group/row relative flex whitespace-pre px-2 ${ROW_CLASS[row.kind]} ${rNotes.length ? NOTE_RING : ''}`}
                >
                  {onLineComment && row.newLine != null && row.kind !== 'del' && (
                    <CommentTrigger line={row.newLine} onOpen={setCommentLine} />
                  )}
                  <span className="w-9 shrink-0 select-none pr-2 text-right text-xs text-muted-foreground">{row.oldLine ?? ''}</span>
                  <span className="w-9 shrink-0 select-none pr-2 text-right text-xs text-muted-foreground">{row.newLine ?? ''}</span>
                  <span className="w-3 shrink-0 select-none opacity-70">{row.prefix}</span>
                  <span data-diff-text className="min-w-0 flex-1">
                    {row.kind === 'meta' || row.kind === 'hunk' ? row.text : <CodeText text={row.text} lang={lang} />}
                  </span>
                </div>
                <RowExtras row={row} notes={rNotes} commentLine={commentLine} onLineComment={onLineComment} onCloseComment={closeComment} />
              </React.Fragment>
            );
          })
        )}
        {hiddenCount > 0 && (
          <div className="px-3 pt-2">
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="cursor-pointer font-sans text-xs text-info-subtle-foreground hover:underline"
            >
              展开剩余 {hiddenCount} 行（共 {rows.length} 行）
            </button>
          </div>
        )}
      </div>
    </DraftContext.Provider>
  );
});
