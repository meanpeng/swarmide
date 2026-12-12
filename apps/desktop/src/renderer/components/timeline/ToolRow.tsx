import { useState, type ReactNode } from 'react';
import { isRunningToolStatus as isRunningStatus } from '@swarmide/shared';
import {
  ArrowRightLeft,
  CircleCheck,
  Contact,
  CircleHelp,
  ClipboardList,
  Eye,
  FileDiff,
  FileSignature,
  FileText,
  GitMerge,
  GitPullRequestArrow,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  SearchCheck,
  Send,
  ShieldAlert,
  SquareTerminal,
  UserMinus,
  Users,
  Workflow,
  Wrench,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { CodeDiffViewer } from '../CodeDiffViewer';
import { ActivityButton, ActivityDetails, ActivityLine } from './ActivityRow';
import {
  classifyTool,
  extractEditDiff,
  extractOtherToolPreview,
  extractReadSearchSummary,
  extractShellInfo,
  extractSwarmMcpSummary,
  formatToolDuration,
  getToolStatusLabel,
  hasInspectableDetail,
  humanizeToolName,
  isFailedToolStatus,
  resolveToolTiming,
  summarizeToolError,
  type ExtractedEditDiff,
} from './toolMeta';
import type { ToolStep, ToolTiming } from '../../store/timelineTypes';

const SWARM_TOOL_ICONS: Record<string, LucideIcon> = {
  propose_staffing: Users,
  assign: Send,
  board_read: ClipboardList,
  board_post: MessageSquare,
  handoff: ArrowRightLeft,
  submit_for_review: GitPullRequestArrow,
  review_verdict: SearchCheck,
  report_done: CircleCheck,
  set_task_contract: FileSignature,
  ask_user: CircleHelp,
  dispute: ShieldAlert,
  accept_and_merge: GitMerge,
  dismiss: UserMinus,
  switch_model: RefreshCw,
  seat_context: Users,
  sync_worktree: RefreshCw,
  model_scorecard_get: Contact,
};

export interface ToolRowProps {
  tool: ToolStep;
  timing?: ToolTiming;
  onInspect?: (tool: ToolStep, timing?: ToolTiming) => void;
  compact?: boolean;
}

export function EditDiffPreview({ diff }: { diff: ExtractedEditDiff }) {
  return diff.mode === 'pair' ? (
    <CodeDiffViewer filePath={diff.filePath} oldContent={diff.oldStr ?? ''} newContent={diff.newStr ?? ''} diffStyle="unified" />
  ) : (
    <CodeDiffViewer filePath={diff.filePath} unifiedDiff={diff.unifiedDiff ?? ''} diffStyle="unified" />
  );
}

function StatusMeta({ status }: { status: string }) {
  const label = getToolStatusLabel(status);
  if (!label) return null;
  const cls =
    status === 'unconfirmed'
      ? 'text-2xs text-muted-foreground'
      : isRunningStatus(status)
        ? 'text-2xs font-medium text-info-subtle-foreground'
        : 'text-2xs font-medium text-destructive-subtle-foreground';
  return <span className={cls}>{label}</span>;
}

function HoverMeta({
  status,
  duration,
  onInspect,
}: {
  status: string;
  duration: string | null;
  onInspect?: (e: React.MouseEvent) => void;
}) {
  if (!duration && !onInspect) return null;
  return (
    <>
      {duration && !isRunningStatus(status) && (
        <span data-testid="tool-duration" className="font-mono text-2xs tabular-nums text-muted-foreground">
          {duration}
        </span>
      )}
      {onInspect && (
        <button
          type="button"
          data-testid="tool-inspect-btn"
          onClick={onInspect}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-sm px-1 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
          title="查看完整入参与输出"
        >
          <Eye className="size-3" />
          <span>详情</span>
        </button>
      )}
    </>
  );
}

const statusIcon = (status: string, fallback: ReactNode): ReactNode =>
  isRunningStatus(status) ? (
    <Loader2 className="animate-spin text-muted-foreground" />
  ) : isFailedToolStatus(status) ? (
    <XCircle className="text-muted-foreground" />
  ) : (
    fallback
  );

function ExpandableToolRow({
  testId,
  icon,
  label,
  meta,
  status,
  duration,
  onInspect,
  open,
  onToggle,
  children,
}: {
  testId: string;
  icon: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  status: string;
  duration: string | null;
  onInspect?: (e: React.MouseEvent) => void;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="min-w-0">
      <div className="group/activity relative flex min-w-0 items-center">
        <ActivityButton
          icon={icon}
          label={label}
          meta={
            <>
              {meta}
              <StatusMeta status={status} />
            </>
          }
          tone={isRunningStatus(status) ? 'running' : 'default'}
          expandable
          open={open}
          aria-expanded={open}
          onClick={onToggle}
          className="flex-1"
        />
        <span className="absolute right-1.5 flex items-center gap-1.5 rounded-sm bg-accent pl-1.5 opacity-0 transition-opacity group-hover/activity:opacity-100 group-focus-within/activity:opacity-100 empty:hidden">
          <HoverMeta status={status} duration={duration} onInspect={onInspect} />
        </span>
      </div>
      {open && <ActivityDetails>{children}</ActivityDetails>}
    </div>
  );
}

export function ToolRow({ tool, timing, onInspect }: ToolRowProps) {
  const [open, setOpen] = useState(false);
  const category = classifyTool(tool);
  const resolvedTiming = resolveToolTiming(tool, timing);
  const duration = formatToolDuration(resolvedTiming);
  const handleInspect =
    Boolean(onInspect) && hasInspectableDetail(tool)
      ? (e: React.MouseEvent) => {
          e.stopPropagation();
          onInspect?.(tool, resolvedTiming);
        }
      : undefined;
  const errorText = tool.error ? (
    <span className="ml-1.5 truncate text-2xs text-destructive-subtle-foreground" title={tool.error}>
      · {summarizeToolError(tool.error)}
    </span>
  ) : null;

  if (category === 'shell') {
    const shell = extractShellInfo(tool);
    if (shell) {
      return (
        <ExpandableToolRow
          testId="tool-card-shell"
          icon={statusIcon(tool.status, <SquareTerminal className="text-muted-foreground" />)}
          label={
            <code className="font-mono text-xs text-foreground-secondary" title={shell.command}>
              $ {shell.command}
            </code>
          }
          meta={
            !open && shell.totalLines > 0 ? (
              <span className="text-2xs tabular-nums text-muted-foreground">{shell.totalLines} 行</span>
            ) : null
          }
          status={tool.status}
          duration={duration}
          onInspect={handleInspect}
          open={open}
          onToggle={() => setOpen((v) => !v)}
        >
          <div className="space-y-1.5 py-1 text-xs">
            {shell.truncated && (
              <div data-testid="shell-tail-notice" className="flex items-center justify-between text-2xs text-muted-foreground">
                <span>
                  尾部预览 · 显示最后 {shell.shownLines} / 共 {shell.totalLines} 行
                </span>
                {handleInspect && (
                  <button
                    type="button"
                    onClick={handleInspect}
                    className="cursor-pointer font-medium text-info-subtle-foreground hover:underline"
                  >
                    查看完整输出
                  </button>
                )}
              </div>
            )}
            {shell.tailPreview ? (
              <pre
                data-testid="shell-tail-preview"
                className="m-0 max-h-[200px] overflow-y-auto whitespace-pre-wrap rounded-md bg-muted px-2.5 py-2 font-mono text-2xs leading-relaxed text-foreground"
              >
                {shell.tailPreview}
              </pre>
            ) : (
              <div className="text-2xs text-muted-foreground">无标准输出</div>
            )}
            {tool.error && (
              <div className="whitespace-pre-wrap rounded-md bg-destructive-subtle px-2.5 py-2 font-mono text-2xs text-destructive-subtle-foreground">
                {tool.error}
              </div>
            )}
          </div>
        </ExpandableToolRow>
      );
    }
  }

  if (category === 'edit') {
    const diff = extractEditDiff(tool);
    if (diff) {
      return (
        <ExpandableToolRow
          testId="tool-card-edit"
          icon={statusIcon(tool.status, <FileDiff className="text-muted-foreground" />)}
          label={
            <>
              <span className="text-muted-foreground">{diff.isNewFile ? '写入' : '编辑'} </span>
              <code className="font-mono text-xs text-foreground-secondary" title={diff.filePath}>
                {diff.shortName}
              </code>
            </>
          }
          meta={
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-2xs tabular-nums">
              {diff.additions > 0 && <span className="text-success-subtle-foreground">+{diff.additions}</span>}
              {diff.deletions > 0 && <span className="text-destructive-subtle-foreground">-{diff.deletions}</span>}
              {diff.editCount > 1 && <span className="font-sans text-muted-foreground">({diff.editCount} 处)</span>}
            </span>
          }
          status={tool.status}
          duration={duration}
          onInspect={handleInspect}
          open={open}
          onToggle={() => setOpen((v) => !v)}
        >
          <div className="max-h-[280px] overflow-y-auto rounded-md border border-border bg-background">
            <EditDiffPreview diff={diff} />
            {tool.error && (
              <div className="m-2 whitespace-pre-wrap rounded-md bg-destructive-subtle p-2 font-mono text-2xs text-destructive-subtle-foreground">
                {tool.error}
              </div>
            )}
          </div>
        </ExpandableToolRow>
      );
    }
  }

  const hoverMeta = <HoverMeta status={tool.status} duration={duration} onInspect={handleInspect} />;
  const tone = isRunningStatus(tool.status) ? ('running' as const) : ('default' as const);

  if (category === 'read' || category === 'search') {
    const s = extractReadSearchSummary(tool);
    const Icon = category === 'search' ? Search : FileText;
    return (
      <ActivityLine
        data-testid={category === 'search' ? 'tool-row-search' : 'tool-row-read'}
        icon={statusIcon(tool.status, <Icon className="text-muted-foreground" />)}
        tone={tone}
        label={
          <>
            {s.verb && <span className="text-muted-foreground">{s.verb} </span>}
            <span
              className={category === 'read' && s.verb ? 'font-mono text-xs text-foreground-secondary' : 'text-foreground-secondary'}
              title={s.fullTarget ?? s.target}
            >
              {s.target}
            </span>
            {s.detail && <span className="ml-1.5 text-2xs text-muted-foreground">{s.detail}</span>}
            {errorText}
          </>
        }
        meta={<StatusMeta status={tool.status} />}
        hoverMeta={hoverMeta}
      />
    );
  }

  if (category === 'swarm_mcp') {
    const sw = extractSwarmMcpSummary(tool);
    const SwarmIcon = SWARM_TOOL_ICONS[sw.actionKey] ?? Workflow;
    return (
      <ActivityLine
        data-testid="tool-row-swarm"
        icon={statusIcon(tool.status, <SwarmIcon className="text-muted-foreground" />)}
        tone={tone}
        label={
          <>
            <span className="text-foreground-secondary">{sw.label}</span>
            {sw.detail && <span className="ml-1.5 text-muted-foreground">{sw.detail}</span>}
            {errorText}
          </>
        }
        meta={<StatusMeta status={tool.status} />}
        hoverMeta={hoverMeta}
      />
    );
  }

  const { label: cleanLabel } = humanizeToolName(tool.name, tool.title);
  const preview = extractOtherToolPreview(tool);
  return (
    <ActivityLine
      data-testid="tool-row-other"
      icon={statusIcon(tool.status, <Wrench className="text-muted-foreground" />)}
      tone={tone}
      label={
        <>
          <span className="text-foreground-secondary">{cleanLabel}</span>
          {preview && preview !== cleanLabel && <span className="ml-1.5 font-mono text-2xs text-muted-foreground">{preview}</span>}
          {errorText}
        </>
      }
      meta={<StatusMeta status={tool.status} />}
      hoverMeta={hoverMeta}
    />
  );
}
