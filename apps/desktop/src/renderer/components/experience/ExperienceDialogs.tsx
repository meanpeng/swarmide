import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, CheckCircle2, Download, FolderOpen, GitMerge, Loader2, RefreshCw, Shield, Sparkles, Trash2,
} from 'lucide-react';
import {
  EXPERIENCE_CATEGORY_LABEL,
  EXPERIENCE_LIMITS,
  type ExperienceCategory,
  type ExperienceCleanupResult,
  type ExperienceEntry,
  type ExperienceExportResult,
  type ExperienceScope,
} from '@swarmide/shared';
import {
  Alert, AlertDescription, AlertTitle, Badge, Button, Dialog, DialogContent,
  DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, Switch, Textarea,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import {
  EXPERIENCE_CATEGORIES,
  cleanupResultSignature,
  countCodePoints,
  parsePathsInput,
  validateExperienceDraft,
} from './experienceHelpers';

export interface ExperienceFormSubmitValues {
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
  detail: string;
  paths: string[];
  pinned: boolean;
}

function FieldHeader({ htmlFor, label, count, max, suffix = '' }: {
  htmlFor: string; label: string; count: number; max: number; suffix?: string;
}) {
  return (
    <div className="flex items-center justify-between text-xs">
      <label htmlFor={htmlFor} className="font-medium text-foreground">{label}</label>
      <span className={cn('tabular-nums text-2xs', count > max ? 'text-destructive-subtle-foreground font-medium' : 'text-muted-foreground')}>
        {count}/{max}{suffix}
      </span>
    </div>
  );
}

const EMPTY_SEAT_OPTIONS: string[] = [];

export function ExperienceFormDialog({
  open, onOpenChange, editingEntry = null, defaultScope = 'seat',
  defaultSeatHandle = null, allowScopeChoice = false, seatHandleOptions = EMPTY_SEAT_OPTIONS, onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingEntry?: ExperienceEntry | null;
  defaultScope?: ExperienceScope;
  defaultSeatHandle?: string | null;
  allowScopeChoice?: boolean;
  seatHandleOptions?: string[];
  onSubmit: (values: ExperienceFormSubmitValues) => Promise<void>;
}) {
  const isEditing = Boolean(editingEntry);
  const [scope, setScope] = useState<ExperienceScope>(editingEntry?.scope ?? defaultScope);
  const [seatHandle, setSeatHandle] = useState(editingEntry?.seatHandle ?? defaultSeatHandle ?? '');
  const [category, setCategory] = useState<ExperienceCategory>(editingEntry?.category ?? 'convention');
  const [title, setTitle] = useState(editingEntry?.title ?? '');
  const [detail, setDetail] = useState(editingEntry?.detail ?? '');
  const [pathsText, setPathsText] = useState(editingEntry?.paths.join('\n') ?? '');
  const [pinned, setPinned] = useState(editingEntry?.pinned ?? false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prevOpenRef = useRef(false);
  const prevEditingIdRef = useRef<string | null>(editingEntry?.id ?? null);
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    const prevEditingId = prevEditingIdRef.current;
    prevOpenRef.current = open;
    prevEditingIdRef.current = editingEntry?.id ?? null;
    if (!open || (wasOpen && prevEditingId === (editingEntry?.id ?? null))) return;
    setScope(editingEntry?.scope ?? defaultScope);
    setSeatHandle(editingEntry?.seatHandle ?? defaultSeatHandle ?? seatHandleOptions[0] ?? '');
    setCategory(editingEntry?.category ?? 'convention');
    setTitle(editingEntry?.title ?? '');
    setDetail(editingEntry?.detail ?? '');
    setPathsText(editingEntry?.paths.join('\n') ?? '');
    setPinned(editingEntry?.pinned ?? false);
    setError(null);
    setSubmitting(false);
  }, [open, editingEntry, defaultScope, defaultSeatHandle, seatHandleOptions]);

  const parsedPaths = useMemo(() => parsePathsInput(pathsText), [pathsText]);
  const titleLen = useMemo(() => countCodePoints(title.trim()), [title]);
  const detailLen = useMemo(() => countCodePoints(detail.trim()), [detail]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const validationError = validateExperienceDraft({ scope, seatHandle, title, detail, paths: parsedPaths });
    if (validationError) { setError(validationError); return; }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        scope, seatHandle: scope === 'seat' ? seatHandle.trim() : null,
        category, title: title.trim(), detail: detail.trim(), paths: parsedPaths, pinned,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent data-testid="experience-form-dialog" className="sm:max-w-[520px]">
        <DialogHeader>
          <DialogTitle>{isEditing ? '编辑项目经验' : '新增项目经验'}</DialogTitle>
          <DialogDescription>
            {isEditing
              ? '修改后的经验会自动同步到当前工作区的本地经验库，后续会话按需生效。'
              : '经验仅保存在当前工作区私有目录，不会自动写入业务代码仓库。'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          {!isEditing && allowScopeChoice ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">适用范围</div>
              <div className="flex items-center gap-2">
                {(['shared', 'seat'] as const).map((s) => (
                  <Button key={s} type="button" size="sm" variant={scope === s ? 'default' : 'outline'} aria-pressed={scope === s} data-testid={`exp-form-scope-${s}`} onClick={() => setScope(s)}>
                    {s === 'shared' ? '工作区公共' : '岗位专属'}
                  </Button>
                ))}
              </div>
              {scope === 'seat' && (
                <div className="space-y-1.5 pt-1">
                  <Input aria-label="归属岗位" data-testid="exp-form-seat-input" value={seatHandle} onChange={(e) => setSeatHandle(e.target.value)} placeholder="输入或点选岗位名称（例如：主控、内核开发、界面审查）" />
                  {seatHandleOptions.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {seatHandleOptions.map((h) => (
                        <button key={h} type="button" onClick={() => setSeatHandle(h)} className={cn('cursor-pointer rounded-full border px-2 py-0.5 text-2xs transition-colors', seatHandle === h ? 'border-primary bg-primary/10 text-foreground font-medium' : 'border-border bg-secondary/50 text-muted-foreground hover:text-foreground')}>
                          @{h}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
              <span>归属范围：</span>
              <span className="font-medium text-foreground">{scope === 'shared' ? '工作区公共' : `岗位专属 · @${seatHandle}`}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-xs font-medium text-foreground">分类</div>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="经验分类">
              {EXPERIENCE_CATEGORIES.map((cat) => (
                <Button key={cat} type="button" role="radio" aria-checked={category === cat} size="sm" variant={category === cat ? 'default' : 'outline'} data-testid={`exp-form-cat-${cat}`} onClick={() => setCategory(cat)}>
                  {EXPERIENCE_CATEGORY_LABEL[cat]}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <FieldHeader htmlFor="exp-form-title" label="标题" count={titleLen} max={EXPERIENCE_LIMITS.TITLE_MAX_LEN} />
            <Input id="exp-form-title" data-testid="exp-form-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="一句话概括经验，不限技术，也可记派活/协作/应急套路（≤ 60 字）" />
          </div>
          <div className="space-y-1">
            <FieldHeader htmlFor="exp-form-detail" label="详细说明" count={detailLen} max={EXPERIENCE_LIMITS.DETAIL_MAX_LEN} />
            <Textarea id="exp-form-detail" data-testid="exp-form-detail" rows={4} value={detail} onChange={(e) => setDetail(e.target.value)} placeholder="写清适用场景、具体做法、协调策略或避坑要点（不超过 600 字）" />
          </div>
          <div className="space-y-1">
            <FieldHeader htmlFor="exp-form-paths" label="关联路径（可选）" count={parsedPaths.length} max={EXPERIENCE_LIMITS.MAX_PATHS} suffix=" 条" />
            <Textarea id="exp-form-paths" data-testid="exp-form-paths" rows={2} value={pathsText} onChange={(e) => setPathsText(e.target.value)} placeholder="可选，每行一个相对路径；派活、协调、流程类经验可留空" className="font-mono text-xs" />
          </div>

          <div className="flex items-center justify-between rounded-lg border border-border bg-muted/30 px-3 py-2">
            <div>
              <div className="text-xs font-medium text-foreground">置顶此条经验</div>
              <div className="text-2xs text-muted-foreground">置顶条目优先展示，且在一键整理时受保护不会被自动清理</div>
            </div>
            <Switch aria-label="置顶此条经验" data-testid="exp-form-pinned" checked={pinned} onCheckedChange={setPinned} />
          </div>

          {error && <Alert variant="destructive" data-testid="exp-form-error"><AlertDescription>{error}</AlertDescription></Alert>}

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" size="sm" disabled={submitting} data-testid="exp-form-submit">
              {submitting && <Loader2 className="size-3.5 animate-spin" />}
              {isEditing ? '保存修改' : '保存经验'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function isConflictError(err: unknown): boolean {
  if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'conflict') return true;
  return /整理预览已过期|计划已变更|conflict/i.test(err instanceof Error ? err.message : String(err));
}

export function ExperienceCleanupDialog({
  open, onOpenChange, scope, seatHandle,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scope?: ExperienceScope;
  seatHandle?: string | null;
}) {
  const { cleanupExperiences, pushNotice } = useSwarmActions();
  const [preview, setPreview] = useState<ExperienceCleanupResult | null>(null);
  const [applied, setApplied] = useState<ExperienceCleanupResult | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [driftWarning, setDriftWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const scopeParams = useMemo(
    () => ({ ...(scope ? { scope } : {}), ...(seatHandle !== undefined ? { seatHandle } : {}) }),
    [scope, seatHandle],
  );

  const loadPreview = useCallback(async () => {
    setLoadingPreview(true);
    setError(null);
    setDriftWarning(null);
    setPreview(null);
    setApplied(null);
    try {
      setPreview(await cleanupExperiences({ dryRun: true, ...scopeParams }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingPreview(false);
    }
  }, [cleanupExperiences, scopeParams]);

  useEffect(() => { if (open) void loadPreview(); }, [open, loadPreview]);

  const handleConfirm = async () => {
    if (executing || !preview) return;
    setExecuting(true);
    setError(null);
    setDriftWarning(null);
    try {
      if (!preview.planToken) {
        const fresh = await cleanupExperiences({ dryRun: true, ...scopeParams });
        if (cleanupResultSignature(fresh) !== cleanupResultSignature(preview)) {
          setPreview(fresh);
          setDriftWarning('整理计划已变更，已自动刷新最新预览，请重新确认。');
          return;
        }
      }
      const res = await cleanupExperiences({
        dryRun: false, ...scopeParams, ...(preview.planToken ? { expectedPlanToken: preview.planToken } : {}),
      });
      setApplied(res);
      pushNotice('info', `经验整理完成：合并 ${res.mergedCount} 条重复，清理 ${res.prunedExpiredCount} 条过期条目。`);
    } catch (err) {
      if (isConflictError(err)) {
        try {
          setPreview(await cleanupExperiences({ dryRun: true, ...scopeParams }));
          setDriftWarning('整理计划已变更，已自动刷新最新预览，请重新确认。');
        } catch (refreshErr) {
          setError(refreshErr instanceof Error ? refreshErr.message : String(refreshErr));
        }
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExecuting(false);
    }
  };

  const scopeTitle = scope === 'seat' && seatHandle ? `@${seatHandle} 岗位经验` : scope === 'shared' ? '工作区公共经验' : '当前工作区全部经验';
  const result = applied ?? preview;
  const hasActions = Boolean(preview && (preview.mergedCount > 0 || preview.prunedExpiredCount > 0 || preview.actions.length > 0));

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!executing) onOpenChange(next); }}>
      <DialogContent data-testid="experience-cleanup-dialog" className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Sparkles className="size-4 text-muted-foreground" /><span>一键整理经验</span></DialogTitle>
          <DialogDescription>整理范围：{scopeTitle}。系统会先预览拟合并的重复条目与拟清理的过期条目，置顶条目始终受保护。</DialogDescription>
        </DialogHeader>
        <div className="space-y-3.5">
          {loadingPreview && (
            <div data-testid="exp-cleanup-loading" className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/30 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /><span>正在分析重复与过期条目…</span>
            </div>
          )}
          {error && <Alert variant="destructive" data-testid="exp-cleanup-error"><AlertDescription>{error}</AlertDescription></Alert>}
          {driftWarning && (
            <Alert variant="warning" data-testid="exp-cleanup-drift-alert">
              <AlertTriangle className="size-4" /><AlertDescription className="text-foreground">{driftWarning}</AlertDescription>
            </Alert>
          )}
          {result && !loadingPreview && (
            <>
              {applied && (
                <Alert variant="success" data-testid="exp-cleanup-done">
                  <CheckCircle2 className="size-4" />
                  <div>
                    <AlertTitle>整理已完成</AlertTitle>
                    <AlertDescription>已合并 {applied.mergedCount} 条重复经验，清理 {applied.prunedExpiredCount} 条过期经验，保留 {applied.protectedPinnedCount} 条受保护置顶经验。</AlertDescription>
                  </div>
                </Alert>
              )}
              <div data-testid="exp-cleanup-stats" className="grid grid-cols-3 gap-2.5">
                {[
                  [applied ? '已合并重复' : '待合并重复', result.mergedCount, false],
                  [applied ? '已清理过期' : '待清理过期', result.prunedExpiredCount, false],
                  ['受保护置顶', result.protectedPinnedCount, true],
                ].map(([label, val, shield]) => (
                  <div key={String(label)} className="rounded-xl border border-border bg-card px-3 py-2.5">
                    <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                      {shield && <Shield className="size-3" />}<span>{label}</span>
                    </div>
                    <div className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">{val}</div>
                  </div>
                ))}
              </div>
              {result.actions.length === 0 ? (
                <div data-testid="exp-cleanup-empty" className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                  当前经验库很整洁，暂无可合并的重复条目或可清理的过期条目。
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">{applied ? '已执行动作明细' : '预计执行动作明细'} ({result.actions.length})</div>
                  <div data-testid="exp-cleanup-actions" className="max-h-[240px] space-y-2 overflow-y-auto rounded-xl border border-border bg-muted/20 p-2.5">
                    {result.actions.map((act, idx) => (
                      <div key={`${act.kind}-${act.keepId ?? idx}-${act.removeIds.join(',')}`} className="space-y-1 rounded-lg border border-border/80 bg-card px-3 py-2 text-xs">
                        <div className="flex items-center gap-1.5">
                          <Badge variant={act.kind === 'merge_duplicate' ? 'info' : 'warning'} className="gap-1">
                            {act.kind === 'merge_duplicate' ? <><GitMerge className="size-3" />合并重复</> : <><Trash2 className="size-3" />清理过期</>}
                          </Badge>
                          <span className="text-2xs text-muted-foreground">{act.reason}</span>
                        </div>
                        {act.keepTitle && <div className="text-foreground">保留：<span className="font-medium">{act.keepTitle}</span></div>}
                        {act.removeTitles.length > 0 && <div className="text-muted-foreground">移除：{act.removeTitles.join('、')}</div>}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        <DialogFooter>
          {!applied && (
            <Button type="button" variant="ghost" size="sm" disabled={loadingPreview || executing} data-testid="exp-cleanup-refresh" onClick={() => void loadPreview()} className="sm:mr-auto">
              <RefreshCw className="size-3.5" />刷新预览
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" disabled={executing} onClick={() => onOpenChange(false)}>{applied ? '完成' : '取消'}</Button>
          {!applied && (
            <Button type="button" size="sm" disabled={loadingPreview || executing || !hasActions} data-testid="exp-cleanup-confirm" onClick={() => void handleConfirm()}>
              {executing && <Loader2 className="size-3.5 animate-spin" />}确认整理
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const DEFAULT_EXPORT_SUBDIR = '.swarmide/experience';

export function ExperienceExportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { exportExperiences, pushNotice } = useSwarmActions();
  const [targetSubdir, setTargetSubdir] = useState(DEFAULT_EXPORT_SUBDIR);
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<ExperienceExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openDirError, setOpenDirError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTargetSubdir(DEFAULT_EXPORT_SUBDIR);
    setExporting(false);
    setResult(null);
    setError(null);
    setOpenDirError(null);
  }, [open]);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (exporting) return;
    const trimmed = targetSubdir.trim();
    if (!trimmed) { setError('请填写导出目标相对目录'); return; }
    setExporting(true);
    setError(null);
    setResult(null);
    try {
      const res = await exportExperiences({ targetSubdir: trimmed });
      setResult(res);
      pushNotice('info', `已导出 ${res.exportedEntries} 条经验到 ${res.relativeDir}（共 ${res.files.length} 个文件）。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleOpenExportDir = async () => {
    if (!result) return;
    setOpenDirError(null);
    if (!window.swarmDesktop?.openInFinder) {
      setOpenDirError('当前运行环境不支持直接打开本地文件夹，请手动前往目标路径查看。');
      return;
    }
    const res = await window.swarmDesktop.openInFinder(result.exportDir);
    if (!res.ok) setOpenDirError(res.error ?? '打开导出目录失败');
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!exporting) onOpenChange(next); }}>
      <DialogContent data-testid="experience-export-dialog" className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Download className="size-4 text-muted-foreground" /><span>导出经验到项目目录</span></DialogTitle>
          <DialogDescription>项目经验默认保存在本地私有空间，不会改动你的代码仓库。确认导出后，会将生效中的经验生成为 Markdown 文件写入目标子目录，方便团队通过 Git 共享。</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleExport(e)} className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="exp-export-subdir" className="text-xs font-medium text-foreground">目标子目录（相对于当前项目根目录）</label>
            <Input id="exp-export-subdir" data-testid="exp-export-subdir-input" value={targetSubdir} disabled={exporting} onChange={(e) => setTargetSubdir(e.target.value)} placeholder={DEFAULT_EXPORT_SUBDIR} className="font-mono text-xs" />
            <p className="text-2xs text-muted-foreground">为避免覆盖手工文档，若目标目录存在非本工具生成的同名文件，导出会被安全拦截并提示。</p>
          </div>
          {error && <Alert variant="destructive" data-testid="exp-export-error"><AlertDescription>{error}</AlertDescription></Alert>}
          {result && (
            <Alert variant="success" data-testid="exp-export-result">
              <CheckCircle2 className="size-4" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <AlertTitle>导出成功 · 共 {result.files.length} 个文件（{result.exportedEntries} 条经验）</AlertTitle>
                <AlertDescription className="space-y-1">
                  <div className="font-mono text-2xs text-foreground break-all">{result.relativeDir}</div>
                  {result.files.length > 0 && (
                    <ul className="max-h-[120px] space-y-0.5 overflow-y-auto font-mono text-2xs">
                      {result.files.map((f) => <li key={f} className="truncate" title={f}>{f}</li>)}
                    </ul>
                  )}
                </AlertDescription>
                <div className="pt-1">
                  <Button type="button" variant="outline" size="sm" data-testid="exp-export-open-dir" onClick={() => void handleOpenExportDir()}>
                    <FolderOpen className="size-3.5" />打开导出目录
                  </Button>
                </div>
                {openDirError && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{openDirError}</p>}
              </div>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={exporting} onClick={() => onOpenChange(false)}>{result ? '完成' : '取消'}</Button>
            <Button type="submit" size="sm" disabled={exporting} data-testid="exp-export-submit">
              {exporting && <Loader2 className="size-3.5 animate-spin" />}{result ? '重新导出' : '确认导出'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
