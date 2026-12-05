import { useState, type ComponentPropsWithoutRef } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronDown, ShieldAlert, ShieldCheck,
  SlidersHorizontal, Sparkles, UserPlus, X, XCircle,
} from 'lucide-react';
import {
  BACKEND_LABEL, type BackendKind, type BoardSeq, type Effort, type PermissionProfile,
  type StaffingProposalPayload, type StaffingRow, type TaskId,
} from '@swarmide/shared';
import {
  Alert, AlertDescription, Badge, Button, Dialog, DialogContent, DialogDescription,
  DialogFooter, DialogHeader, DialogTitle, Input, type BadgeProps,
} from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { SandboxBadge } from '../SandboxBadge';
import { BackendIcon, SeatAvatar, formatEffortLabel, formatModelShortName } from '../../lib/avatars';
import { summarizeBackendQuotaPools } from '../../lib/metricsFormat';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';

const normalizeRow = (row: StaffingRow): StaffingRow => ({
  ...row, model: { ...row.model }, permission: row.access === 'read' ? 'read_only' : row.permission,
});

function StaffingSelect({ className = '', ...props }: ComponentPropsWithoutRef<'select'>) {
  return (
    <span className="relative block">
      <select {...props} className={`peer h-7 w-full appearance-none rounded-md border border-input bg-background py-0.5 pl-2 pr-7 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:bg-muted disabled:text-muted-foreground ${className}`} />
      <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
    </span>
  );
}

function summarizePerm(row: StaffingRow): { label: string; variant: NonNullable<BadgeProps['variant']> } {
  if (row.access === 'read' || row.permission === 'read_only') {
    return row.model.backend === 'antigravity' ? { label: '宿主只读', variant: 'warning' } : { label: '只读', variant: 'muted' };
  }
  if (row.permission === 'full_access') return { label: '高危·跳过确认', variant: 'destructive' };
  if (row.permission === 'auto_edit') return { label: '写·自动编辑', variant: 'info' };
  return { label: '写·每次确认', variant: 'secondary' };
}

const shortEffort = (effort: Effort | null) =>
  !effort || effort === 'none' ? '' : effort === 'medium' ? '中' : formatEffortLabel(effort) || effort;

export function StaffingCard({
  taskId, proposalSeq, payload, inDock = false,
}: { taskId: TaskId; proposalSeq: BoardSeq; payload: StaffingProposalPayload; inDock?: boolean }) {
  const { decideStaffing } = useSwarmActions();
  const { quotas, talent, modelLists } = useShallowSwarm((s) => ({
    quotas: s.quotas, talent: s.talent, modelLists: s.modelLists,
  }));
  const [rows, setRows] = useState<StaffingRow[]>(() => payload.rows.map(normalizeRow));
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [rationaleExpanded, setRationaleExpanded] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirmFullAccessModal, setConfirmFullAccessModal] = useState(false);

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
            <span className="text-foreground/85">{approved ? '已批准招聘' : '已拒绝招聘'}</span>
            <span className="mx-1.5 text-muted-foreground/60">·</span>
            {payload.rows.map((r) => `${approved ? '@' : ''}${r.handle}（${formatModelShortName(r.model.modelId)}）`).join('、')}
          </>
        }
      >
        {payload.rationale && <div className="text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>}
        <div className="divide-y divide-border">
          {payload.rows.map((r, i) => {
            const perm = summarizePerm(normalizeRow(r));
            return (
              <div key={`${r.handle}-${i}`} className="flex items-center justify-between gap-2 py-1.5">
                <div className="flex min-w-0 items-center gap-2">
                  <SeatAvatar handle={r.handle} size={18} />
                  <span className="shrink-0 font-medium text-foreground">{r.handle}</span>
                  <div className="min-w-0 truncate text-muted-foreground"><MarkdownContent content={r.charter.responsibility} inline /></div>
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
    if (def) updateRow(idx, { candidateId: null, model: { backend, modelId: def.modelId, effort: def.efforts[0] ?? null } });
  };

  const fullAccessRows = rows.filter((r) => r.permission === 'full_access');
  const quotaWarnings = Array.from(new Set(rows.map((r) => r.model.backend))).flatMap((b) => {
    const pools = summarizeBackendQuotaPools(quotas, b);
    const exhausted = pools.filter((p) => p.status === 'exhausted');
    if (b === 'codex' && pools.length > 1 && exhausted.length < pools.length) return [];
    return exhausted.map((p) => `${BACKEND_LABEL[b]}${p.group ? ` (${p.group})` : ''}：${p.label}`);
  });

  const commitDecision = async (decision: 'approve' | 'reject') => {
    setSubmitting(true);
    try { await decideStaffing(taskId, proposalSeq, decision, decision === 'approve' ? rows.map(normalizeRow) : undefined); }
    finally { setSubmitting(false); }
  };

  return (
    <div data-testid={`staffing-card-${proposalSeq}`} className={inDock ? 'space-y-2.5' : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs'}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-info/10 text-info-subtle-foreground"><UserPlus className="size-3.5" /></span>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-ui font-semibold text-foreground">招聘计划审批</span>
            <span className="text-xs text-muted-foreground">{rows.length} 个职位</span>
          </div>
          {payload.rationale && (
            <div onClick={() => setRationaleExpanded((v) => !v)} className={`mt-0.5 cursor-pointer text-xs text-muted-foreground ${rationaleExpanded ? '' : 'line-clamp-2'}`} title={payload.rationale}>
              <MarkdownContent content={payload.rationale} compact preserveLineBreaks />
            </div>
          )}
        </div>
      </div>

      {quotaWarnings.length > 0 && (
        <Alert variant="destructive" className="rounded-md px-2.5 py-1.5">
          <AlertTriangle className="size-3.5 shrink-0" />
          <AlertDescription className="truncate text-xs text-destructive-subtle-foreground">额度提醒：{quotaWarnings.join(' · ')}</AlertDescription>
        </Alert>
      )}

      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
        {rows.map((row, idx) => {
          const isEditing = editingIdx === idx;
          const backendModels = modelLists.find((m) => m.backend === row.model.backend)?.models ?? [];
          const efforts: Effort[] = backendModels.find((m) => m.modelId === row.model.modelId)?.efforts ?? ['low', 'medium', 'high'];
          const selectedEffort = row.model.effort ?? (efforts.includes('medium') ? 'medium' : efforts[0]);
          const matchedTalent = talent.find((t) => t.id === row.candidateId || (t.model.backend === row.model.backend && t.model.modelId === row.model.modelId));
          const isAgyReadOnly = row.model.backend === 'antigravity' && (row.permission === 'read_only' || row.access === 'read');
          const permBadge = summarizePerm(row);
          const effShort = shortEffort(row.model.effort);

          return (
            <div key={idx} data-testid={`staffing-row-${idx}`}>
              <div className="flex items-center justify-between gap-3 px-3 py-2 transition-colors hover:bg-muted/40">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <SeatAvatar handle={row.handle} size={20} />
                  <span className="shrink-0 text-ui font-semibold text-foreground">{row.handle}</span>
                  <div className="min-w-0 truncate text-xs text-muted-foreground" title={row.charter.responsibility}>
                    <MarkdownContent content={row.charter.responsibility} inline />
                  </div>
                  {row.checks.length > 0 && <span className="hidden shrink-0 text-2xs text-info-subtle-foreground sm:inline-block">审 {row.checks.map((c) => `@${c}`).join('、')}</span>}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button type="button" onClick={() => setEditingIdx(isEditing ? null : idx)} className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-accent" title={`${BACKEND_LABEL[row.model.backend]} · ${row.model.modelId}（点击调整）`}>
                    <BackendIcon backend={row.model.backend} size={11} />
                    <span className="max-w-[120px] truncate">{formatModelShortName(row.model.modelId)}</span>
                    {effShort && <span className="text-muted-foreground">· {effShort}</span>}
                  </button>
                  <Badge variant={permBadge.variant} className="shrink-0 rounded-md">{permBadge.label}</Badge>
                  <Button type="button" variant={isEditing ? 'default' : 'ghost'} size="icon-sm" aria-label={`调整 ${row.handle} 配置`} aria-expanded={isEditing} onClick={() => setEditingIdx(isEditing ? null : idx)} title={isEditing ? '收起配置' : '调整模型或权限'}>
                    <SlidersHorizontal className="size-3.5" />
                  </Button>
                </div>
              </div>

              {(row.permission === 'full_access' || isAgyReadOnly || row.permission === 'auto_edit') && (
                <div className="flex flex-wrap gap-1.5 px-3 pb-2">
                  <SandboxBadge backend={row.model.backend} permission={row.permission} />
                  {row.permission === 'full_access' && row.model.backend === 'antigravity' && (
                    <Badge variant="warning" data-testid="agy-full-access-note" className="rounded-md"><ShieldCheck className="size-3 shrink-0" /><span>Antigravity 的完全放行仍可能要求确认</span></Badge>
                  )}
                  {row.permission === 'full_access' && (
                    <Badge variant="destructive" className="rounded-md"><ShieldAlert className="size-3 shrink-0" /><span>该职位请求「完全放行」，批准开工前将要求二次确认</span></Badge>
                  )}
                  {isAgyReadOnly && (
                    <Badge variant="warning" className="rounded-md"><ShieldCheck className="size-3 shrink-0" /><span>Antigravity 无 CLI 层强制只读，本职位只读由宿主拒绝审批保证</span></Badge>
                  )}
                </div>
              )}

              {isEditing && (
                <div data-testid={`staffing-editor-${idx}`} className="space-y-2 border-t border-border bg-muted/30 px-3 py-2.5">
                  <div className="grid grid-cols-12 gap-2">
                    <label className="col-span-3 space-y-1">
                      <span className="block text-2xs text-muted-foreground">职位名</span>
                      <Input value={row.handle} onChange={(e) => updateRow(idx, { handle: e.target.value })} aria-label="职位名称" className="h-7 px-2 text-xs font-medium" />
                    </label>
                    <label className="col-span-3 space-y-1">
                      <span className="block text-2xs text-muted-foreground">后端</span>
                      <StaffingSelect value={row.model.backend} aria-label="后端" onChange={(e) => handleBackendChange(idx, e.target.value as BackendKind)}>
                        {(['claude-code', 'codex', 'antigravity'] as const).map((b) => (
                          <option key={b} value={b} disabled={b !== row.model.backend && !modelLists.some((m) => m.backend === b && m.models.length > 0)}>{BACKEND_LABEL[b]}</option>
                        ))}
                      </StaffingSelect>
                    </label>
                    <label className="col-span-4 space-y-1">
                      <span className="block text-2xs text-muted-foreground">模型</span>
                      <StaffingSelect
                        value={row.model.modelId}
                        aria-label="模型"
                        onChange={(e) => {
                          const modelId = e.target.value;
                          const nextEffs = backendModels.find((m) => m.modelId === modelId)?.efforts ?? [];
                          updateRow(idx, { candidateId: null, model: { ...row.model, modelId, effort: row.model.effort && nextEffs.includes(row.model.effort) ? row.model.effort : null } });
                        }}
                      >
                        {backendModels.map((m) => <option key={m.modelId} value={m.modelId}>{m.label}</option>)}
                        {!backendModels.some((m) => m.modelId === row.model.modelId) && <option value={row.model.modelId}>{row.model.modelId}</option>}
                      </StaffingSelect>
                    </label>
                    <label className="col-span-2 space-y-1">
                      <span className="block text-2xs text-muted-foreground">档位</span>
                      <StaffingSelect value={selectedEffort ?? ''} disabled={efforts.length === 0} aria-label="推理档位" onChange={(e) => updateRow(idx, { model: { ...row.model, effort: e.target.value as Effort } })}>
                        {row.model.effort && !efforts.includes(row.model.effort) && <option value={row.model.effort}>{formatEffortLabel(row.model.effort) || row.model.effort}</option>}
                        {efforts.map((eff) => <option key={eff} value={eff}>{formatEffortLabel(eff) || eff}</option>)}
                      </StaffingSelect>
                    </label>
                  </div>
                  <div className="grid grid-cols-2 items-end gap-2">
                    <label className="min-w-0 space-y-1">
                      <span className="block text-2xs text-muted-foreground">读写权限</span>
                      <StaffingSelect value={row.access} aria-label="读写权限" onChange={(e) => { const access = e.target.value as 'read' | 'write'; updateRow(idx, { access, permission: access === 'read' ? 'read_only' : row.permission === 'read_only' ? 'auto_edit' : row.permission }); }}>
                        <option value="read">只读岗</option>
                        <option value="write">写入岗（独立工作树）</option>
                      </StaffingSelect>
                    </label>
                    <label className="min-w-0 space-y-1">
                      <span className="block text-2xs text-muted-foreground">审批策略</span>
                      <StaffingSelect disabled={row.access === 'read'} value={row.access === 'read' ? 'read_only' : row.permission} aria-label="审批策略" onChange={(e) => { const p = e.target.value as PermissionProfile; updateRow(idx, { permission: p, access: p === 'read_only' ? 'read' : 'write' }); }} className={row.permission === 'full_access' ? 'border-destructive/40 bg-destructive/8 font-medium text-destructive-subtle-foreground' : ''}>
                        <option value="read_only">只读模式</option>
                        <option value="ask">每次确认</option>
                        <option value="auto_edit">自动编辑</option>
                        <option value="full_access">完全放行（高风险）</option>
                      </StaffingSelect>
                    </label>
                  </div>
                  {matchedTalent && (
                    <div className="flex items-start gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-2xs text-muted-foreground">
                      <Sparkles className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                      <span className="leading-relaxed">
                        <span className="font-medium text-foreground">擅长：</span>{matchedTalent.strengths}
                        <span className="mx-1.5 text-border">·</span>
                        <span className="font-medium text-foreground">短板：</span>{matchedTalent.weaknesses}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <span className="text-2xs text-muted-foreground">点击右侧配置图标可调整模型或权限</span>
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => void commitDecision('reject')}><X className="size-3.5" />拒绝</Button>
          <Button type="button" size="sm" disabled={submitting} onClick={() => (fullAccessRows.length > 0 ? setConfirmFullAccessModal(true) : void commitDecision('approve'))}>
            <Check className="size-3.5" />{submitting ? '启动中…' : '批准开工'}
          </Button>
        </div>
      </div>

      <Dialog open={confirmFullAccessModal} onOpenChange={setConfirmFullAccessModal}>
        <DialogContent aria-label="确认批准完全放行职位" aria-labelledby={undefined} className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm text-destructive-subtle-foreground"><ShieldAlert className="size-4" /><span>二次确认：包含「完全放行」职位</span></DialogTitle>
            <DialogDescription className="pt-1 text-ui leading-relaxed text-muted-foreground">
              以下职位将以 <strong className="text-destructive-subtle-foreground">完全放行 (full_access)</strong> 启动：
              <strong className="mx-1 text-foreground">{fullAccessRows.map((r) => `@${r.handle}`).join('、')}</strong>
              。它们可免审批执行常规命令与文件修改（硬门禁仍会拦截）。确认批准开工？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setConfirmFullAccessModal(false)}>取消</Button>
            <Button type="button" variant="destructive" size="sm" onClick={() => { setConfirmFullAccessModal(false); void commitDecision('approve'); }}>确认风险并批准开工</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
