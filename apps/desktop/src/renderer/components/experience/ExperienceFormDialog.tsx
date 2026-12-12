import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  EXPERIENCE_CATEGORY_LABEL,
  EXPERIENCE_LIMITS,
  type ExperienceCategory,
  type ExperienceEntry,
  type ExperienceScope,
} from '@swarmide/shared';
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Switch,
  Textarea,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { errorMessage } from '../shared';
import { EXPERIENCE_CATEGORIES, countCodePoints, parsePathsInput, validateExperienceDraft } from './experienceHelpers';

export interface ExperienceFormSubmitValues {
  scope: ExperienceScope;
  seatHandle: string | null;
  category: ExperienceCategory;
  title: string;
  detail: string;
  paths: string[];
  pinned: boolean;
}

interface FormDraft {
  scope: ExperienceScope;
  seatHandle: string;
  category: ExperienceCategory;
  title: string;
  detail: string;
  pathsText: string;
  pinned: boolean;
}

const initDraft = (
  entry: ExperienceEntry | null,
  defaultScope: ExperienceScope,
  defaultSeatHandle: string | null,
  opts: string[],
): FormDraft => ({
  scope: entry?.scope ?? defaultScope,
  seatHandle: entry?.seatHandle ?? defaultSeatHandle ?? opts[0] ?? '',
  category: entry?.category ?? 'convention',
  title: entry?.title ?? '',
  detail: entry?.detail ?? '',
  pathsText: entry?.paths.join('\n') ?? '',
  pinned: entry?.pinned ?? false,
});

function FieldHeader({
  htmlFor,
  label,
  count,
  max,
  suffix = '',
}: {
  htmlFor: string;
  label: string;
  count: number;
  max: number;
  suffix?: string;
}) {
  return (
    <div className="flex items-center justify-between text-xs">
      <label htmlFor={htmlFor} className="font-medium text-foreground">
        {label}
      </label>
      <span
        className={cn('tabular-nums text-2xs', count > max ? 'font-medium text-destructive-subtle-foreground' : 'text-muted-foreground')}
      >
        {count}/{max}
        {suffix}
      </span>
    </div>
  );
}

const EMPTY_SEAT_OPTIONS: string[] = [];

export function ExperienceFormDialog({
  open,
  onOpenChange,
  editingEntry = null,
  defaultScope = 'seat',
  defaultSeatHandle = null,
  allowScopeChoice = false,
  seatHandleOptions = EMPTY_SEAT_OPTIONS,
  onSubmit,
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
  const [draft, setDraft] = useState<FormDraft>(() => initDraft(editingEntry, defaultScope, defaultSeatHandle, []));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const patch = (p: Partial<FormDraft>) => setDraft((d) => ({ ...d, ...p }));

  const prevRef = useRef({ open: false, id: editingEntry?.id ?? (null as string | null) });
  useEffect(() => {
    const id = editingEntry?.id ?? null;
    const prev = prevRef.current;
    prevRef.current = { open, id };
    if (!open || (prev.open && prev.id === id)) return;
    setDraft(initDraft(editingEntry, defaultScope, defaultSeatHandle, seatHandleOptions));
    setError(null);
    setSubmitting(false);
  }, [open, editingEntry, defaultScope, defaultSeatHandle, seatHandleOptions]);

  const parsedPaths = useMemo(() => parsePathsInput(draft.pathsText), [draft.pathsText]);
  const titleLen = useMemo(() => countCodePoints(draft.title.trim()), [draft.title]);
  const detailLen = useMemo(() => countCodePoints(draft.detail.trim()), [draft.detail]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const validationError = validateExperienceDraft({ ...draft, paths: parsedPaths });
    if (validationError) {
      setError(validationError);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        scope: draft.scope,
        seatHandle: draft.scope === 'seat' ? draft.seatHandle.trim() : null,
        category: draft.category,
        title: draft.title.trim(),
        detail: draft.detail.trim(),
        paths: parsedPaths,
        pinned: draft.pinned,
      });
      onOpenChange(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
    >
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
                  <Button
                    key={s}
                    type="button"
                    size="sm"
                    variant={draft.scope === s ? 'default' : 'outline'}
                    aria-pressed={draft.scope === s}
                    data-testid={`exp-form-scope-${s}`}
                    onClick={() => patch({ scope: s })}
                  >
                    {s === 'shared' ? '工作区公共' : '成员专属'}
                  </Button>
                ))}
              </div>
              {draft.scope === 'seat' && (
                <div className="space-y-1.5 pt-1">
                  <Input
                    aria-label="归属成员"
                    data-testid="exp-form-seat-input"
                    value={draft.seatHandle}
                    onChange={(e) => patch({ seatHandle: e.target.value })}
                    placeholder="输入或点选成员名称（例如：主控、内核开发、界面审查）"
                  />
                  {seatHandleOptions.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {seatHandleOptions.map((h) => (
                        <button
                          key={h}
                          type="button"
                          onClick={() => patch({ seatHandle: h })}
                          className={cn(
                            'cursor-pointer rounded-full border px-2 py-0.5 text-2xs transition-colors',
                            draft.seatHandle === h
                              ? 'border-primary bg-sidebar-selected font-medium text-foreground'
                              : 'border-border bg-surface text-muted-foreground hover:text-foreground',
                          )}
                        >
                          @{h}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-muted-foreground">
              <span>归属范围：</span>
              <span className="font-medium text-foreground">
                {draft.scope === 'shared' ? '工作区公共' : `成员专属 · @${draft.seatHandle}`}
              </span>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-xs font-medium text-foreground">分类</div>
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="经验分类">
              {EXPERIENCE_CATEGORIES.map((cat) => (
                <Button
                  key={cat}
                  type="button"
                  role="radio"
                  aria-checked={draft.category === cat}
                  size="sm"
                  variant={draft.category === cat ? 'default' : 'outline'}
                  data-testid={`exp-form-cat-${cat}`}
                  onClick={() => patch({ category: cat })}
                >
                  {EXPERIENCE_CATEGORY_LABEL[cat]}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <FieldHeader htmlFor="exp-form-title" label="标题" count={titleLen} max={EXPERIENCE_LIMITS.TITLE_MAX_LEN} />
            <Input
              id="exp-form-title"
              data-testid="exp-form-title"
              value={draft.title}
              onChange={(e) => patch({ title: e.target.value })}
              placeholder="一句话概括经验，不限技术，也可记派活/协作/应急套路（≤ 60 字）"
            />
          </div>
          <div className="space-y-1">
            <FieldHeader htmlFor="exp-form-detail" label="详细说明" count={detailLen} max={EXPERIENCE_LIMITS.DETAIL_MAX_LEN} />
            <Textarea
              id="exp-form-detail"
              data-testid="exp-form-detail"
              rows={4}
              value={draft.detail}
              onChange={(e) => patch({ detail: e.target.value })}
              placeholder="写清适用场景、具体做法、协调策略或避坑要点（不超过 600 字）"
            />
          </div>
          <div className="space-y-1">
            <FieldHeader
              htmlFor="exp-form-paths"
              label="关联路径（可选）"
              count={parsedPaths.length}
              max={EXPERIENCE_LIMITS.MAX_PATHS}
              suffix=" 条"
            />
            <Textarea
              id="exp-form-paths"
              data-testid="exp-form-paths"
              rows={2}
              value={draft.pathsText}
              onChange={(e) => patch({ pathsText: e.target.value })}
              placeholder="可选，每行一个相对路径；派活、协调、流程类经验可留空"
              className="font-mono text-xs"
            />
          </div>

          <div className="flex items-center justify-between rounded-lg border border-border bg-surface px-3 py-2">
            <div>
              <div className="text-xs font-medium text-foreground">置顶此条经验</div>
              <div className="text-2xs text-muted-foreground">置顶条目优先展示，且在一键整理时受保护不会被自动清理</div>
            </div>
            <Switch
              aria-label="置顶此条经验"
              data-testid="exp-form-pinned"
              checked={draft.pinned}
              onCheckedChange={(pinned) => patch({ pinned })}
            />
          </div>

          {error && (
            <Alert variant="destructive" data-testid="exp-form-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>
              取消
            </Button>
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
