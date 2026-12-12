import { useState, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronDown, SlidersHorizontal, UserPlus, X, XCircle } from 'lucide-react';
import {
  BACKEND_LABEL,
  MEMBER_ROLE_CATEGORIES,
  ROLE_CATEGORY_LABEL,
  type BackendKind,
  type BoardSeq,
  type Effort,
  type MemberRoleCategory,
  type StaffingProposalPayload,
  type StaffingRow,
  type TaskId,
} from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, Input, type BadgeProps } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { SandboxBadge } from '../SandboxBadge';
import { BackendIcon, SeatAvatar, formatEffortLabel, formatModelShortName } from '../../lib/avatars';
import { summarizeBackendQuotaPools } from '../../lib/metricsFormat';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import { DecisionCardHeader, CardShell, ReceiptDot } from './cardPrimitives';
import { EphemeralTag } from '../EphemeralTag';

const normalizeRow = (row: StaffingRow): StaffingRow => ({
  ...row,
  roleCategory: row.roleCategory ?? (row.access === 'write' ? 'impl' : 'review'),
  model: { ...row.model },
});

function SelectField({
  label,
  className = 'min-w-0',
  selectClassName = '',
  children,
  ...props
}: ComponentPropsWithoutRef<'select'> & {
  label: string;
  selectClassName?: string;
  children: ReactNode;
}) {
  return (
    <label className={`${className} space-y-1`}>
      <span className="block text-2xs text-muted-foreground">{label}</span>
      <span className="relative block">
        <select
          {...props}
          className={`peer h-7 w-full appearance-none rounded-md border border-input bg-background py-0.5 pl-2 pr-7 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:bg-muted disabled:text-muted-foreground ${selectClassName}`}
        >
          {children}
        </select>
        <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
      </span>
    </label>
  );
}

function summarizePerm(row: StaffingRow): { label: string; variant: NonNullable<BadgeProps['variant']> } {
  return row.access === 'read' ? { label: '只读', variant: 'muted' } : { label: '写·沙箱内自动编辑', variant: 'info' };
}

const shortEffort = (effort: Effort | null) =>
  !effort || effort === 'none' ? '' : effort === 'medium' ? '中' : formatEffortLabel(effort) || effort;

export function StaffingCard({
  taskId,
  proposalSeq,
  payload,
  inDock = false,
}: {
  taskId: TaskId;
  proposalSeq: BoardSeq;
  payload: StaffingProposalPayload;
  inDock?: boolean;
}) {
  const { decideStaffing } = useSwarmActions();
  const { quotas, modelLists } = useShallowSwarm((s) => ({ quotas: s.quotas, modelLists: s.modelLists }));
  const [rows, setRows] = useState<StaffingRow[]>(() => payload.rows.map(normalizeRow));
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [rationaleExpanded, setRationaleExpanded] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  if (payload.status !== 'pending') {
    const approved = payload.status === 'approved';
    return (
      <ActivityDisclosure
        data-testid={`staffing-receipt-${proposalSeq}`}
        open={receiptOpen}
        onOpenChange={setReceiptOpen}
        icon={approved ? <CheckCircle2 className="text-muted-foreground" /> : <XCircle className="text-muted-foreground" />}
        label={
          <>
            <span className="text-foreground-secondary">{approved ? '已批准招聘' : '已拒绝招聘'}</span>
            <ReceiptDot />
            {payload.rows.map((r) => `${approved ? '@' : ''}${r.handle}（${formatModelShortName(r.model.modelId)}）`).join('、')}
          </>
        }
      >
        {payload.rationale && (
          <div className="text-muted-foreground">
            <MarkdownContent content={payload.rationale} compact preserveLineBreaks />
          </div>
        )}
        <div className="divide-y divide-border">
          {payload.rows.map((r, i) => {
            const perm = summarizePerm(normalizeRow(r));
            return (
              <div key={`${r.handle}-${i}`} className="flex items-center justify-between gap-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  <SeatAvatar handle={r.handle} size={18} />
                  <span className="shrink-0 font-medium text-foreground">{r.handle}</span>
                  {r.ephemeral && <EphemeralTag />}
                  <div className="min-w-0 truncate text-muted-foreground">
                    <MarkdownContent content={r.charter.responsibility} inline />
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                  <BackendIcon backend={r.model.backend} size={11} />
                  <span>{formatModelShortName(r.model.modelId)}</span>
                  <Badge variant={perm.variant}>{perm.label}</Badge>
                </div>
              </div>
            );
          })}
        </div>
      </ActivityDisclosure>
    );
  }

  const updateRow = (idx: number, patch: Partial<StaffingRow>) =>
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  const handleBackendChange = (idx: number, backend: BackendKind) => {
    const group = modelLists.find((m) => m.backend === backend);
    const def = group?.models.find((m) => m.isDefault) ?? group?.models[0];
    if (def) updateRow(idx, { model: { backend, modelId: def.modelId, effort: def.efforts[0] ?? null } });
  };

  const quotaWarnings = [...new Set(rows.map((r) => r.model.backend))].flatMap((b) => {
    const pools = summarizeBackendQuotaPools(quotas, b);
    const exhausted = pools.filter((p) => p.status === 'exhausted');
    if (b === 'codex' && pools.length > 1 && exhausted.length < pools.length) return [];
    return exhausted.map((p) => `${BACKEND_LABEL[b]}${p.group ? ` (${p.group})` : ''}：${p.label}`);
  });

  const commitDecision = async (decision: 'approve' | 'reject') => {
    setSubmitting(true);
    try {
      await decideStaffing(taskId, proposalSeq, decision, decision === 'approve' ? rows.map(normalizeRow) : undefined);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <CardShell inDock={inDock} data-testid={`staffing-card-${proposalSeq}`}>
      <DecisionCardHeader
        icon={<UserPlus className="size-3.5" />}
        tone="info"
        pending={!inDock}
        title="招聘额度不足"
        detail={`${rows.length} 名成员`}
        description={
          payload.rationale ? (
            <div
              onClick={() => setRationaleExpanded((v) => !v)}
              className={`cursor-pointer ${rationaleExpanded ? '' : 'line-clamp-2'}`}
              title={payload.rationale}
            >
              <MarkdownContent content={payload.rationale} compact preserveLineBreaks />
            </div>
          ) : undefined
        }
      />

      {quotaWarnings.length > 0 && (
        <Alert variant="destructive" className="rounded-md px-2.5 py-1.5">
          <AlertTriangle className="size-3.5 shrink-0" />
          <AlertDescription className="truncate text-xs text-destructive-subtle-foreground">
            额度提醒：{quotaWarnings.join(' · ')}
          </AlertDescription>
        </Alert>
      )}

      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
        {rows.map((row, idx) => {
          const isEditing = editingIdx === idx;
          const backendModels = modelLists.find((m) => m.backend === row.model.backend)?.models ?? [];
          const efforts: Effort[] = backendModels.find((m) => m.modelId === row.model.modelId)?.efforts ?? ['low', 'medium', 'high'];
          const selectedEffort = row.model.effort ?? (efforts.includes('medium') ? 'medium' : efforts[0]);
          const permBadge = summarizePerm(row);
          const effShort = shortEffort(row.model.effort);

          return (
            <div key={idx} data-testid={`staffing-row-${idx}`}>
              <div className="flex items-center justify-between gap-3 px-3 py-2 transition-colors hover:bg-surface">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <SeatAvatar handle={row.handle} size={20} />
                  <span className="shrink-0 text-ui font-semibold text-foreground">{row.handle}</span>
                  {row.ephemeral && <EphemeralTag />}
                  <div className="min-w-0 truncate text-xs text-muted-foreground" title={row.charter.responsibility}>
                    <MarkdownContent content={row.charter.responsibility} inline />
                  </div>
                  {row.checks.length > 0 && (
                    <span className="hidden shrink-0 text-2xs text-info-subtle-foreground sm:inline-block">
                      审 {row.checks.map((c) => `@${c}`).join('、')}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setEditingIdx(isEditing ? null : idx)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-accent"
                    title={`${BACKEND_LABEL[row.model.backend]} · ${row.model.modelId}（点击调整）`}
                  >
                    <BackendIcon backend={row.model.backend} size={11} />
                    <span className="max-w-[120px] truncate">{formatModelShortName(row.model.modelId)}</span>
                    {effShort && <span className="text-muted-foreground">· {effShort}</span>}
                  </button>
                  <Badge variant={permBadge.variant} className="shrink-0 rounded-md">
                    {permBadge.label}
                  </Badge>
                  <Button
                    type="button"
                    variant={isEditing ? 'default' : 'ghost'}
                    size="icon-sm"
                    aria-label={`调整 ${row.handle} 配置`}
                    aria-expanded={isEditing}
                    onClick={() => setEditingIdx(isEditing ? null : idx)}
                    title={isEditing ? '收起配置' : '调整模型或权限'}
                  >
                    <SlidersHorizontal className="size-3.5" />
                  </Button>
                </div>
              </div>

              {row.access === 'write' && (
                <div className="flex flex-wrap gap-1.5 px-3 pb-2">
                  <SandboxBadge backend={row.model.backend} permission="auto_edit" />
                  {row.access === 'write' && row.charter.autoApproveCommands.length > 0 && (
                    <div
                      data-testid={`staffing-auto-approve-${idx}`}
                      className="flex w-full flex-wrap items-center gap-1 rounded-md border border-border bg-surface px-2 py-1 text-2xs text-muted-foreground"
                    >
                      <span className="shrink-0">预设自动放行（命中即跳过确认）：</span>
                      {row.charter.autoApproveCommands.map((cmd) => (
                        <code key={cmd} className="rounded bg-background px-1 py-0.5 font-mono text-foreground">
                          {cmd}
                        </code>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {isEditing && (
                <div data-testid={`staffing-editor-${idx}`} className="space-y-2 border-t border-border bg-surface px-3 py-2.5">
                  <div className="grid grid-cols-12 gap-2">
                    <label className="col-span-3 space-y-1">
                      <span className="block text-2xs text-muted-foreground">成员名</span>
                      <Input
                        value={row.handle}
                        onChange={(e) => updateRow(idx, { handle: e.target.value })}
                        aria-label="成员名称"
                        className="h-7 px-2 text-xs font-medium"
                      />
                    </label>
                    <SelectField
                      label="后端"
                      className="col-span-3"
                      value={row.model.backend}
                      aria-label="后端"
                      onChange={(e) => handleBackendChange(idx, e.target.value as BackendKind)}
                    >
                      {(['claude-code', 'codex', 'antigravity'] as const).map((b) => (
                        <option
                          key={b}
                          value={b}
                          disabled={b !== row.model.backend && !modelLists.some((m) => m.backend === b && m.models.length > 0)}
                        >
                          {BACKEND_LABEL[b]}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField
                      label="模型"
                      className="col-span-4"
                      value={row.model.modelId}
                      aria-label="模型"
                      onChange={(e) => {
                        const modelId = e.target.value;
                        const nextEffs = backendModels.find((m) => m.modelId === modelId)?.efforts ?? [];
                        updateRow(idx, {
                          model: {
                            ...row.model,
                            modelId,
                            effort: row.model.effort && nextEffs.includes(row.model.effort) ? row.model.effort : null,
                          },
                        });
                      }}
                    >
                      {backendModels.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.label}
                        </option>
                      ))}
                      {!backendModels.some((m) => m.modelId === row.model.modelId) && (
                        <option value={row.model.modelId}>{row.model.modelId}</option>
                      )}
                    </SelectField>
                    <SelectField
                      label="档位"
                      className="col-span-2"
                      value={selectedEffort ?? ''}
                      disabled={!efforts.length}
                      aria-label="推理档位"
                      onChange={(e) => updateRow(idx, { model: { ...row.model, effort: e.target.value as Effort } })}
                    >
                      {row.model.effort && !efforts.includes(row.model.effort) && (
                        <option value={row.model.effort}>{formatEffortLabel(row.model.effort) || row.model.effort}</option>
                      )}
                      {efforts.map((eff) => (
                        <option key={eff} value={eff}>
                          {formatEffortLabel(eff) || eff}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                  <div className="grid grid-cols-3 items-end gap-2">
                    <SelectField
                      label="岗位分类"
                      value={row.roleCategory ?? (row.access === 'write' ? 'impl' : 'review')}
                      aria-label="岗位分类"
                      onChange={(e) => updateRow(idx, { roleCategory: e.target.value as MemberRoleCategory })}
                    >
                      {MEMBER_ROLE_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {ROLE_CATEGORY_LABEL[cat]}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField
                      label="读写权限"
                      value={row.access}
                      aria-label="读写权限"
                      onChange={(e) => {
                        const access = e.target.value as 'read' | 'write';
                        updateRow(idx, { access });
                      }}
                    >
                      <option value="read">只读岗</option>
                      <option value="write">写入岗（独立工作树）</option>
                    </SelectField>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-2xs text-muted-foreground">点击右侧配置图标可调整模型或读写岗位</span>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => void commitDecision('reject')}>
            <X className="size-3.5" />
            拒绝
          </Button>
          <Button type="button" size="sm" disabled={submitting} onClick={() => void commitDecision('approve')}>
            <Check className="size-3.5" />
            {submitting ? '启动中…' : '批准开工'}
          </Button>
        </div>
      </div>
    </CardShell>
  );
}
