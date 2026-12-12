import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, GitMerge, Loader2, RefreshCw, Shield, Sparkles, Trash2 } from 'lucide-react';
import type { ExperienceCleanupResult, ExperienceScope } from '@swarmide/shared';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SectionLabel,
  EmptyState,
} from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { errorMessage } from '../shared';
import { cleanupResultSignature } from './experienceHelpers';

const DRIFT_MSG = '整理计划已变更，已自动刷新最新预览，请重新确认。';
const isConflictError = (err: unknown): boolean =>
  (Boolean(err) && typeof err === 'object' && (err as { code?: unknown }).code === 'conflict') ||
  /整理预览已过期|计划已变更|conflict/i.test(errorMessage(err));

export function ExperienceCleanupDialog({
  open,
  onOpenChange,
  scope,
  seatHandle,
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
      setError(errorMessage(err));
    } finally {
      setLoadingPreview(false);
    }
  }, [cleanupExperiences, scopeParams]);

  useEffect(() => {
    if (open) void loadPreview();
  }, [open, loadPreview]);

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
          setDriftWarning(DRIFT_MSG);
          return;
        }
      }
      const res = await cleanupExperiences({
        dryRun: false,
        ...scopeParams,
        ...(preview.planToken ? { expectedPlanToken: preview.planToken } : {}),
      });
      setApplied(res);
      pushNotice('info', `经验整理完成：合并 ${res.mergedCount} 条重复，清理 ${res.prunedExpiredCount} 条过期条目。`);
    } catch (err) {
      if (isConflictError(err)) {
        try {
          setPreview(await cleanupExperiences({ dryRun: true, ...scopeParams }));
          setDriftWarning(DRIFT_MSG);
        } catch (refreshErr) {
          setError(errorMessage(refreshErr));
        }
        return;
      }
      setError(errorMessage(err));
    } finally {
      setExecuting(false);
    }
  };

  const scopeTitle =
    scope === 'seat' && seatHandle ? `@${seatHandle} 成员经验` : scope === 'shared' ? '工作区公共经验' : '当前工作区全部经验';
  const result = applied ?? preview;
  const hasActions = Boolean(preview && (preview.mergedCount > 0 || preview.prunedExpiredCount > 0 || preview.actions.length > 0));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!executing) onOpenChange(next);
      }}
    >
      <DialogContent data-testid="experience-cleanup-dialog" className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-muted-foreground" />
            <span>一键整理经验</span>
          </DialogTitle>
          <DialogDescription>
            整理范围：{scopeTitle}。系统会先预览拟合并的重复条目与拟清理的过期条目，置顶条目始终受保护。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3.5">
          {loadingPreview && (
            <div
              data-testid="exp-cleanup-loading"
              className="flex items-center justify-center gap-2 rounded-xl border border-border bg-surface py-8 text-xs text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" />
              <span>正在分析重复与过期条目…</span>
            </div>
          )}
          {error && (
            <Alert variant="destructive" data-testid="exp-cleanup-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {driftWarning && (
            <Alert variant="warning" data-testid="exp-cleanup-drift-alert">
              <AlertTriangle className="size-4" />
              <AlertDescription className="text-foreground">{driftWarning}</AlertDescription>
            </Alert>
          )}
          {result && !loadingPreview && (
            <>
              {applied && (
                <Alert variant="success" data-testid="exp-cleanup-done">
                  <CheckCircle2 className="size-4" />
                  <div>
                    <AlertTitle>整理已完成</AlertTitle>
                    <AlertDescription>
                      已合并 {applied.mergedCount} 条重复经验，清理 {applied.prunedExpiredCount} 条过期经验，保留{' '}
                      {applied.protectedPinnedCount} 条受保护置顶经验。
                    </AlertDescription>
                  </div>
                </Alert>
              )}
              <div data-testid="exp-cleanup-stats" className="grid grid-cols-3 gap-2.5">
                {(
                  [
                    [applied ? '已合并重复' : '待合并重复', result.mergedCount, false],
                    [applied ? '已清理过期' : '待清理过期', result.prunedExpiredCount, false],
                    ['受保护置顶', result.protectedPinnedCount, true],
                  ] as const
                ).map(([label, val, shield]) => (
                  <div key={label} className="rounded-xl border border-border bg-card px-3 py-2.5">
                    <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                      {shield && <Shield className="size-3" />}
                      <span>{label}</span>
                    </div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-foreground">{val}</div>
                  </div>
                ))}
              </div>
              {!result.actions.length ? (
                <EmptyState variant="framed" data-testid="exp-cleanup-empty" className="py-6">
                  当前经验库很整洁，暂无可合并的重复条目或可清理的过期条目。
                </EmptyState>
              ) : (
                <div className="space-y-1.5">
                  <SectionLabel>
                    {applied ? '已执行动作明细' : '预计执行动作明细'} ({result.actions.length})
                  </SectionLabel>
                  <div
                    data-testid="exp-cleanup-actions"
                    className="max-h-[240px] space-y-2 overflow-y-auto rounded-xl border border-border bg-surface p-2.5"
                  >
                    {result.actions.map((act, idx) => (
                      <div
                        key={`${act.kind}-${act.keepId ?? idx}-${act.removeIds.join(',')}`}
                        className="space-y-1 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                      >
                        <div className="flex items-center gap-1.5">
                          <Badge variant={act.kind === 'merge_duplicate' ? 'info' : 'warning'} className="gap-1">
                            {act.kind === 'merge_duplicate' ? (
                              <>
                                <GitMerge className="size-3" />
                                合并重复
                              </>
                            ) : (
                              <>
                                <Trash2 className="size-3" />
                                清理过期
                              </>
                            )}
                          </Badge>
                          <span className="text-2xs text-muted-foreground">{act.reason}</span>
                        </div>
                        {act.keepTitle && (
                          <div className="text-foreground">
                            保留：<span className="font-medium">{act.keepTitle}</span>
                          </div>
                        )}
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
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loadingPreview || executing}
              data-testid="exp-cleanup-refresh"
              onClick={() => void loadPreview()}
              className="sm:mr-auto"
            >
              <RefreshCw className="size-3.5" />
              刷新预览
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" disabled={executing} onClick={() => onOpenChange(false)}>
            {applied ? '完成' : '取消'}
          </Button>
          {!applied && (
            <Button
              type="button"
              size="sm"
              disabled={loadingPreview || executing || !hasActions}
              data-testid="exp-cleanup-confirm"
              onClick={() => void handleConfirm()}
            >
              {executing && <Loader2 className="size-3.5 animate-spin" />}确认整理
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
