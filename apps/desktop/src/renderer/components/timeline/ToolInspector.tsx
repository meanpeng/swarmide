import { useMemo, type ReactNode } from 'react';
import { isRunningToolStatus } from '@swarmide/shared';
import { Check, CheckCircle2, Copy, FileDiff, FileText, Loader2, Search, Sparkles, Terminal, Wrench, X, XCircle } from 'lucide-react';
import {
  Badge,
  Button,
  Separator,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  EmptyState,
} from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';
import { useCopyFeedback } from '../shared';
import {
  classifyTool,
  extractEditDiff,
  formatToolDuration,
  getToolStatusLabel,
  humanizeToolName,
  isFailedToolStatus,
  resolveToolTiming,
} from './toolMeta';
import { EditDiffPreview } from './ToolRow';
import type { InspectedToolTarget } from '../../store/timelineTypes';

function CopySnippetButton({ text, label }: { text: string; label: string }) {
  const [copied, copy] = useCopyFeedback(1500, { optimistic: true });
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={() => copy(text)}
      className="h-6 gap-1 px-1.5 text-2xs text-muted-foreground hover:text-foreground"
    >
      {copied ? (
        <>
          <Check className="size-3 text-success-subtle-foreground" />
          <span className="text-success-subtle-foreground">已复制</span>
        </>
      ) : (
        <>
          <Copy className="size-3" />
          <span>{label}</span>
        </>
      )}
    </Button>
  );
}

function PayloadSection({
  title,
  copyLabel,
  text,
  emptyText,
  testId,
  maxHeight,
}: {
  title: ReactNode;
  copyLabel: string;
  text: string | null | undefined;
  emptyText: string;
  testId: string;
  maxHeight: string;
}) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-foreground">{title}</span>
        {text && <CopySnippetButton text={text} label={copyLabel} />}
      </div>
      {text ? (
        <pre
          data-testid={testId}
          className={`m-0 ${maxHeight} overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground`}
        >
          {text}
        </pre>
      ) : (
        <EmptyState variant="framed" className="px-3 py-2.5 text-left">
          {emptyText}
        </EmptyState>
      )}
    </section>
  );
}

const CAT_ICONS = { shell: Terminal, edit: FileDiff, search: Search, read: FileText, swarm_mcp: Sparkles, other: Wrench } as const;

function ToolInspectorPanel({ target, onClose }: { target: InspectedToolTarget; onClose: () => void }) {
  const { tool, timing, seatHandle } = target;
  const CategoryIcon = CAT_ICONS[classifyTool(tool)];
  const { label } = humanizeToolName(tool.name, tool.title);
  const duration = formatToolDuration(resolveToolTiming(tool, timing));
  const editDiff = useMemo(() => extractEditDiff(tool), [tool]);
  const inputText = useMemo(() => {
    if (tool.input === undefined) return null;
    if (typeof tool.input === 'string') return tool.input;
    try {
      return JSON.stringify(tool.input, null, 2);
    } catch {
      return String(tool.input);
    }
  }, [tool.input]);
  const outputLines = useMemo(
    () => (tool.output ? tool.output.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n').length : 0),
    [tool.output],
  );
  const isRunning = isRunningToolStatus(tool.status);
  const isFailed = isFailedToolStatus(tool.status);
  const isUnconfirmed = tool.status === 'unconfirmed';

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-label="工具调用详情"
        data-testid="tool-inspector-drawer"
        className="w-[540px] max-w-[92vw] sm:max-w-[540px]"
      >
        <SheetHeader className="flex-row items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <CategoryIcon className="size-4 shrink-0 text-muted-foreground" />
              <SheetTitle className="truncate">{label}</SheetTitle>
              <Badge variant={isUnconfirmed ? 'muted' : isRunning ? 'info' : isFailed ? 'destructive' : 'success'} className="shrink-0">
                {!isUnconfirmed &&
                  (isRunning ? (
                    <Loader2 className="size-2.5 animate-spin" />
                  ) : isFailed ? (
                    <XCircle className="size-2.5" />
                  ) : (
                    <CheckCircle2 className="size-2.5" />
                  ))}
                {getToolStatusLabel(tool.status) ?? '已完成'}
              </Badge>
            </div>
            <SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs">
              <span>{tool.name}</span>
              <span>·</span>
              <span>{tool.toolKind}</span>
              {duration && (
                <>
                  <span>·</span>
                  <span data-testid="tool-inspector-duration">耗时 {duration}</span>
                </>
              )}
              {seatHandle && (
                <>
                  <span>·</span>
                  <span className="font-sans">@{seatHandle}</span>
                </>
              )}
            </SheetDescription>
          </div>
          <SheetClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭工具详情"
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </Button>
          </SheetClose>
        </SheetHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {tool.error && (
            <section className="space-y-1.5">
              <div className="text-xs font-medium text-destructive-subtle-foreground">错误信息</div>
              <pre className="m-0 whitespace-pre-wrap break-words rounded-xl border border-destructive-line bg-destructive-subtle p-3 font-mono text-xs leading-relaxed text-destructive-subtle-foreground">
                {tool.error}
              </pre>
            </section>
          )}
          {editDiff && (
            <section className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-medium text-foreground">变更预览</span>
                <span className="max-w-[320px] truncate font-mono text-2xs" title={editDiff.filePath}>
                  {editDiff.filePath}
                </span>
              </div>
              <div className="max-h-[300px] overflow-y-auto overflow-x-hidden rounded-xl border border-border bg-card">
                <EditDiffPreview diff={editDiff} />
              </div>
            </section>
          )}
          <PayloadSection
            title="完整入参"
            copyLabel="复制入参"
            text={inputText}
            emptyText="无结构化入参"
            testId="tool-inspector-input"
            maxHeight="max-h-[300px]"
          />
          <PayloadSection
            title={
              <>
                完整输出
                {outputLines > 0 && <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">（共 {outputLines} 行）</span>}
              </>
            }
            copyLabel="复制输出"
            text={tool.output}
            emptyText={isRunning ? '工具仍在执行中，等待输出…' : '无输出内容'}
            testId="tool-inspector-output"
            maxHeight="max-h-[420px]"
          />
          <Separator />
          <section className="font-mono text-2xs text-muted-foreground">toolCallId: {tool.toolCallId}</section>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function ToolInspector() {
  const { setInspectedTool } = useSwarmActions();
  const inspectedTool = useSwarmSelector((s) => s.inspectedTool);
  return inspectedTool ? <ToolInspectorPanel target={inspectedTool} onClose={() => setInspectedTool(null)} /> : null;
}
