import { useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, CornerUpLeft, Terminal } from 'lucide-react';
import { formatCommitRef, type AssignmentId, type BoardEvent, type DeliveryPreflightResult, type SeatId } from '@swarmide/shared';
import { Badge, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ActivityButton, ActivityDetails } from './ActivityRow';
import { truncateText } from '../shared';
import { commandOutcomeLabel, type CommandRequestBundle } from './commandRequests';
import type { HandleOf } from './mainline';

const RAW_OUTPUT_MAX_CHARS = 1200;
const RAW_OUTPUT_MAX_LINES = 18;
/** Raw outputs the user expanded, keyed by the caller's `persistKey` (task + requestId for command cards). */
const expandedOutputs = new Set<string>();

/** Verbatim raw output viewer: preserves kernel redaction and exact bytes, truncates long text with an expand toggle. */
function RawOutputBlock({
  output,
  testId = 'command-request-output',
  persistKey,
}: {
  output: string;
  testId?: string;
  /** Keeps the expanded state across row remounts (e.g. a command card re-anchored by paging). */
  persistKey?: string;
}) {
  const [expanded, setExpandedState] = useState(() => (persistKey ? expandedOutputs.has(persistKey) : false));
  const setExpanded = (update: (v: boolean) => boolean) => {
    const next = update(expanded);
    if (persistKey) {
      if (next) expandedOutputs.add(persistKey);
      else expandedOutputs.delete(persistKey);
    }
    setExpandedState(next);
  };
  const lines = output.split('\n');
  const isLong = output.length > RAW_OUTPUT_MAX_CHARS || lines.length > RAW_OUTPUT_MAX_LINES;
  const shown = isLong && !expanded ? lines.slice(0, RAW_OUTPUT_MAX_LINES).join('\n').slice(0, RAW_OUTPUT_MAX_CHARS) : output;

  return (
    <div className="space-y-1">
      <pre
        data-testid={testId}
        data-truncated={isLong && !expanded ? 'true' : undefined}
        className="max-h-[260px] overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface px-2.5 py-2 font-mono text-2xs leading-relaxed text-foreground"
      >
        {shown}
        {isLong && !expanded ? '\n…（已截断）' : ''}
      </pre>
      {isLong && (
        <button
          type="button"
          data-testid={`${testId}-toggle`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="cursor-pointer rounded-sm text-2xs font-medium text-muted-foreground hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {expanded ? '收起原始输出' : `展开全部原始输出（共 ${lines.length} 行）`}
        </button>
      )}
    </div>
  );
}

/**
 * Cards the user expanded, by task + requestId. Loading the original request re-anchors the bundle at an older
 * seq (a different row), so the open state must outlive the row instance for the merged card to stay expanded.
 */
const expandedRequests = new Set<string>();

/** Approval reason from the claim, plus the response's note only when it says something different. */
function commandReasons(bundle: CommandRequestBundle): { label: string; text: string }[] {
  const claim = bundle.claim?.payload.reason ?? '';
  const res = bundle.response?.payload;
  const out: { label: string; text: string }[] = [];
  if (claim) out.push({ label: '审批理由', text: claim });
  if (res?.reason && res.reason !== claim) {
    const label =
      res.outcome === 'unknown'
        ? '恢复说明'
        : res.outcome === 'denied'
          ? '拒绝理由'
          : res.outcome === 'refused'
            ? '未执行说明'
            : claim
              ? '执行说明'
              : '审批理由';
    out.push({ label, text: res.reason });
  }
  return out;
}

export function CommandRequestRow({
  bundle,
  handleOf,
  isHighlighted,
  onLoadRequest,
}: {
  bundle: CommandRequestBundle;
  handleOf: HandleOf;
  isHighlighted: boolean;
  /** Pages the original `command_request` in through the timeline's history jump. */
  onLoadRequest?: (requestSeq: number) => void;
}) {
  const openKey = `${bundle.events[0]?.taskId ?? ''}:${bundle.requestId}`;
  const [open, setOpenState] = useState(() => expandedRequests.has(openKey));
  const setOpen = (next: boolean) => {
    if (next) expandedRequests.add(openKey);
    else expandedRequests.delete(openKey);
    setOpenState(next);
  };
  const reasons = commandReasons(bundle);
  const status = commandOutcomeLabel(bundle.state);
  const seatHandle = bundle.seatId ? (handleOf(bundle.seatId) ?? '成员') : '成员';
  const commandText = bundle.request?.payload.command ?? '';
  const commandPreview = commandText ? truncateText(commandText.split(/\r?\n/, 1)[0] ?? '', 64) : '';
  const label = commandPreview ? `@${seatHandle} 命令申请：${commandPreview}` : `@${seatHandle} 命令申请（${bundle.requestId}）`;

  const approverSeatId = bundle.response?.payload.approverSeatId ?? bundle.claim?.payload.approverSeatId ?? null;
  const approverHandle = approverSeatId ? (handleOf(approverSeatId) ?? '主控') : null;
  const network = bundle.response?.payload.network ?? bundle.claim?.payload.network ?? false;
  const requestSeq = bundle.request?.ev.seq ?? bundle.claim?.payload.requestSeq ?? bundle.response?.payload.requestSeq ?? null;

  const icon =
    status.tone === 'success' ? (
      <CheckCircle2 className="text-success-subtle-foreground" />
    ) : status.tone === 'warning' ? (
      <AlertTriangle className="text-warning-subtle-foreground" />
    ) : bundle.state?.status === 'running' ? (
      <Clock className="text-muted-foreground" />
    ) : (
      <Terminal className="text-muted-foreground" />
    );

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      id={`board-seq-${bundle.primarySeq}`}
      data-testid={`command-request-summary-${bundle.requestId}`}
      data-request-id={bundle.requestId}
      data-assignment-id={bundle.assignmentId ?? undefined}
      className={cn('min-w-0', isHighlighted && 'seq-highlight rounded-xl')}
    >
      {bundle.seqs.slice(1).map((s) => (
        <span key={s} id={`board-seq-${s}`} aria-hidden="true" />
      ))}
      <CollapsibleTrigger asChild>
        <ActivityButton
          icon={icon}
          label={label}
          tone={status.tone}
          expandable
          open={open}
          meta={
            <>
              <Badge
                variant={status.tone === 'success' ? 'success' : status.tone === 'warning' ? 'warning' : 'secondary'}
                className="px-1.5 py-0 text-2xs"
              >
                {status.text}
              </Badge>
              {network && (
                <Badge variant="outline" className="px-1.5 py-0 text-2xs">
                  允许联网
                </Badge>
              )}
              <span className="font-mono text-2xs tabular-nums text-muted-foreground">{bundle.requestId}</span>
            </>
          }
        />
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <ActivityDetails className="space-y-2 py-1.5 text-xs text-foreground">
          {bundle.request ? (
            <div className="space-y-1">
              <div className="text-2xs font-medium text-muted-foreground">申请命令</div>
              <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-2xs text-foreground">
                {bundle.request.payload.command || '（命令内容缺失）'}
              </pre>
              {bundle.request.payload.cwd && (
                <div className="text-2xs text-muted-foreground">
                  目录：<code className="font-mono">{bundle.request.payload.cwd}</code>
                </div>
              )}
              {bundle.request.payload.reason && <div className="text-2xs text-muted-foreground">理由：{bundle.request.payload.reason}</div>}
              {bundle.request.payload.review.note && (
                <div className="text-2xs text-muted-foreground">AI 参考：{bundle.request.payload.review.note}</div>
              )}
            </div>
          ) : (
            <div
              data-testid="command-request-missing-request"
              className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-dashed border-border bg-surface px-2.5 py-1.5 text-2xs text-muted-foreground"
            >
              <span>原始命令申请详情缺失（可能位于更早的分页记录{requestSeq !== null ? `，申请记录 #${requestSeq}` : ''}）</span>
              {requestSeq !== null && onLoadRequest && (
                <button
                  type="button"
                  data-testid="command-request-load-request"
                  onClick={() => onLoadRequest(requestSeq)}
                  className="cursor-pointer rounded-sm font-medium text-foreground underline-offset-2 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  加载原申请 #{requestSeq}
                </button>
              )}
            </div>
          )}

          {bundle.response ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
                {approverHandle && <span>审批：@{approverHandle}</span>}
                <span>
                  决定：
                  {bundle.response.payload.decision === 'deny' ? '拒绝' : bundle.response.payload.decision === 'allow' ? '批准' : '未知'}
                </span>
                <span>结果：{status.text}</span>
                {bundle.response.payload.network && <span>网络：允许联网</span>}
              </div>
              {reasons.map((r) => (
                <div key={r.label} data-testid="command-request-reason" className="text-2xs text-muted-foreground">
                  {r.label}：{r.text}
                </div>
              ))}
              {bundle.response.payload.output ? (
                <div className="space-y-1">
                  <div className="text-2xs font-medium text-muted-foreground">原始输出</div>
                  <RawOutputBlock output={bundle.response.payload.output} testId="command-request-output" persistKey={openKey} />
                </div>
              ) : (
                <div data-testid="command-request-output-empty" className="text-2xs text-muted-foreground">
                  无输出。
                </div>
              )}
            </div>
          ) : bundle.claim ? (
            <div data-testid="command-request-missing-response" className="space-y-0.5 text-2xs text-muted-foreground">
              <div>
                {approverHandle ? `@${approverHandle} 已批准，` : ''}内核正在代执行{bundle.claim.payload.network ? '（允许联网）' : ''}
                ，尚无执行结果与输出。
              </div>
              {reasons.map((r) => (
                <div key={r.label} data-testid="command-request-reason">
                  {r.label}：{r.text}
                </div>
              ))}
            </div>
          ) : (
            <div data-testid="command-request-missing-response" className="text-2xs text-muted-foreground">
              尚无主控审批与执行结果记录。
            </div>
          )}
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Pointer left where a late response arrived: status only, no output; activating it returns to the original card. */
export function CommandLateResponseRow({
  bundle,
  handleOf,
  onJumpToCard,
}: {
  bundle: CommandRequestBundle;
  handleOf: HandleOf;
  onJumpToCard: (seq: number) => void;
}) {
  const status = commandOutcomeLabel(bundle.state);
  const seatHandle = bundle.seatId ? (handleOf(bundle.seatId) ?? '成员') : '成员';
  return (
    <div data-testid={`command-late-response-${bundle.requestId}`} data-request-id={bundle.requestId} className="min-w-0">
      <ActivityButton
        icon={<CornerUpLeft className="text-muted-foreground" />}
        label={`@${seatHandle} 的命令申请已返回结果：${status.text}`}
        aria-label={`@${seatHandle} 的命令申请 ${bundle.requestId} 已返回结果：${status.text}，跳回原命令卡`}
        onClick={() => onJumpToCard(bundle.primarySeq)}
        meta={<span className="text-2xs text-muted-foreground">跳回原卡</span>}
      />
    </div>
  );
}

/** Compact, keyboard-reachable result chip on a folded assignment run: jumps to the command's single card. */
export function CommandResultJump({ bundle, onJumpToCard }: { bundle: CommandRequestBundle; onJumpToCard: (seq: number) => void }) {
  const status = commandOutcomeLabel(bundle.state);
  return (
    <button
      type="button"
      data-testid={`collab-run-command-result-${bundle.requestId}`}
      aria-label={`命令申请 ${bundle.requestId} 结果：${status.text}，跳到命令卡`}
      onClick={() => onJumpToCard(bundle.primarySeq)}
      className={cn(
        'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-2xs transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
        status.tone === 'success'
          ? 'text-success-subtle-foreground'
          : status.tone === 'warning'
            ? 'text-warning-subtle-foreground'
            : 'text-muted-foreground',
      )}
    >
      <Terminal aria-hidden="true" className="size-3" />
      <span>命令结果：{status.text}</span>
    </button>
  );
}

interface ParsedPreflightFailed {
  assignmentId: AssignmentId | null;
  deliverySha: string;
  authorSeatId: SeatId | null;
  reason: 'failed' | 'stale';
  preflight: DeliveryPreflightResult[];
}

const PREFLIGHT_STATUS_LABEL: Record<DeliveryPreflightResult['status'], string> = {
  passed: '通过',
  failed: '失败',
  timed_out: '超时',
  unavailable: '不可用',
};

const VALID_CHECK_STATUSES = new Set<DeliveryPreflightResult['status']>(['passed', 'failed', 'unavailable', 'timed_out']);

/** Typed check results from a payload's `preflight` array; malformed entries are skipped. */
export function parsePreflightList(raw: unknown): DeliveryPreflightResult[] {
  const preflight: DeliveryPreflightResult[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.command !== 'string' ||
      typeof r.status !== 'string' ||
      !VALID_CHECK_STATUSES.has(r.status as DeliveryPreflightResult['status'])
    )
      continue;
    preflight.push({
      command: r.command,
      status: r.status as DeliveryPreflightResult['status'],
      exitCode: typeof r.exitCode === 'number' && Number.isFinite(r.exitCode) ? r.exitCode : null,
      ...(typeof r.output === 'string' ? { output: r.output } : {}),
    });
  }
  return preflight;
}

/** One row per kernel-run check: command, status (通过 / 失败 / 超时 / 不可用), exit code and verbatim output. */
export function PreflightCheckList({ items }: { items: readonly DeliveryPreflightResult[] }) {
  return (
    <div className="space-y-2">
      {items.map((item, idx) => (
        <div key={`${item.command}:${idx}`} data-testid={`preflight-check-item-${idx}`} className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 text-2xs">
            <code className="font-mono text-foreground">{item.command}</code>
            <Badge variant={item.status === 'passed' ? 'success' : 'warning'} className="px-1.5 py-0 text-2xs">
              {PREFLIGHT_STATUS_LABEL[item.status]}
            </Badge>
            {item.exitCode !== null && <span className="font-mono tabular-nums text-muted-foreground">退出码 {item.exitCode}</span>}
          </div>
          {item.output ? <RawOutputBlock output={item.output} testId={`preflight-check-output-${idx}`} /> : null}
        </div>
      ))}
    </div>
  );
}

export function parsePreflightFailedPayload(ev: BoardEvent): ParsedPreflightFailed | null {
  if (ev.kind !== 'handoff' || ev.payload?.type !== 'delivery_preflight_failed') return null;
  const p = ev.payload;
  return {
    assignmentId: p.anchor && 'assignment' in p.anchor ? p.anchor.assignment : null,
    deliverySha: p.deliverySha,
    authorSeatId: p.authorSeatId,
    reason: p.reason,
    preflight: p.preflight,
  };
}

export function PreflightFailedRow({
  ev,
  parsed,
  handleOf,
  isHighlighted,
  incoming = false,
}: {
  ev: BoardEvent;
  parsed: ParsedPreflightFailed;
  handleOf: HandleOf;
  isHighlighted: boolean;
  incoming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const author = parsed.authorSeatId ? (handleOf(parsed.authorSeatId) ?? '成员') : '成员';
  const failedItems = parsed.preflight.filter((r) => r.status !== 'passed');
  const label =
    parsed.reason === 'stale'
      ? `提审检查作废 · @${author}`
      : `提审检查未通过 · @${author}${parsed.preflight.length > 0 ? `（${failedItems.length}/${parsed.preflight.length} 项未通过）` : ''}`;
  const commitChip = parsed.deliverySha ? formatCommitRef(parsed.deliverySha) : null;

  const row = (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      id={`board-seq-${ev.seq}`}
      data-testid="preflight-failed-row"
      data-assignment-id={parsed.assignmentId ?? undefined}
      data-incoming={incoming || undefined}
      className={cn(
        'min-w-0',
        incoming && 'w-fit max-w-[76%] rounded-xl border border-border bg-card p-0.5 shadow-xs',
        isHighlighted && 'seq-highlight rounded-xl',
      )}
    >
      <CollapsibleTrigger asChild>
        <ActivityButton
          icon={<AlertTriangle className="text-warning-subtle-foreground" />}
          label={label}
          tone="warning"
          expandable
          open={open}
          meta={commitChip ? <span className="font-mono text-2xs tabular-nums text-muted-foreground">{commitChip}</span> : undefined}
        />
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <ActivityDetails className={cn('space-y-2 py-1.5 text-xs text-foreground', incoming && 'mr-3')}>
          {parsed.reason === 'stale' && (
            <div className="text-2xs text-muted-foreground">候选提交、派工单、审查人或检查约定在检查期间发生变化，本次检查作废。</div>
          )}
          {parsed.preflight.length > 0 ? (
            <PreflightCheckList items={parsed.preflight} />
          ) : (
            <div data-testid="preflight-missing-details" className="text-2xs text-muted-foreground">
              无结构化检查失败详情。
            </div>
          )}
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );

  return incoming ? <div className="flex justify-end">{row}</div> : row;
}
