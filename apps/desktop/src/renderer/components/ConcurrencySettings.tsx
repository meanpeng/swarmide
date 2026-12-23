import { useCallback, useEffect, useState } from 'react';
import { Minus, Plus, RotateCcw } from '@/lib/icons';
import {
  CONCURRENCY_LIMIT_MAX,
  CONCURRENCY_LIMIT_MIN,
  DEFAULT_MAX_GLOBAL_CONCURRENT,
  DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  type ConcurrencySettings as ConcurrencyConfig,
} from '@swarmide/shared';
import { Button, Input, ListGroup, PageSection } from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';

const DEFAULT_CONFIG: ConcurrencyConfig = {
  maxGlobalConcurrent: DEFAULT_MAX_GLOBAL_CONCURRENT,
  maxPerBackendConcurrent: DEFAULT_MAX_PER_BACKEND_CONCURRENT,
};

function clampLimit(value: number): number {
  return Math.min(CONCURRENCY_LIMIT_MAX, Math.max(CONCURRENCY_LIMIT_MIN, Math.round(value)));
}

interface LimitRowProps {
  id: string;
  title: string;
  description: string;
  value: number | null;
  disabled: boolean;
  onChange: (next: number) => void;
}

function LimitRow({ id, title, description, value, disabled, onChange }: LimitRowProps) {
  const [draft, setDraft] = useState(value === null ? '' : String(value));
  useEffect(() => {
    setDraft(value === null ? '' : String(value));
  }, [value]);

  const commitDraft = () => {
    if (value === null) return;
    const parsed = Number(draft.trim());
    if (!Number.isFinite(parsed)) {
      setDraft(String(value));
      return;
    }
    const next = clampLimit(parsed);
    setDraft(String(next));
    if (next !== value) onChange(next);
  };

  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{title}</div>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || value === null || value <= CONCURRENCY_LIMIT_MIN}
          data-testid={`${id}-dec`}
          aria-label={`减少${title}`}
          onClick={() => value !== null && onChange(clampLimit(value - 1))}
          className="h-8 w-8 px-0"
        >
          <Minus className="size-3.5" />
        </Button>
        <Input
          type="number"
          min={CONCURRENCY_LIMIT_MIN}
          max={CONCURRENCY_LIMIT_MAX}
          step={1}
          value={draft}
          disabled={disabled || value === null}
          data-testid={`${id}-input`}
          aria-label={title}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitDraft}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            }
          }}
          className="h-8 w-16 text-center text-xs tabular-nums"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || value === null || value >= CONCURRENCY_LIMIT_MAX}
          data-testid={`${id}-inc`}
          aria-label={`增加${title}`}
          onClick={() => value !== null && onChange(clampLimit(value + 1))}
          className="h-8 w-8 px-0"
        >
          <Plus className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}

/** 「成员并发」：可调单引擎并发上限与全局成员并发上限，修改后即时持久化并触发队列调度。 */
export function ConcurrencySettings() {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [settings, setSettings] = useState<ConcurrencyConfig | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void ctl.settings
      .getConcurrency()
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch(() => {
        if (alive) setSettings(DEFAULT_CONFIG);
      });
    return () => {
      alive = false;
    };
  }, [client, ctl]);

  const save = useCallback(
    async (patch: Partial<ConcurrencyConfig>) => {
      if (!client) return;
      setBusy(true);
      try {
        setSettings(await ctl.settings.setConcurrency(patch));
      } catch (err) {
        pushNotice('error', `保存成员并发设置失败：${err instanceof Error ? err.message : String(err)}`, null);
      } finally {
        setBusy(false);
      }
    },
    [client, ctl, pushNotice],
  );

  const isDefault = Boolean(
    settings &&
    settings.maxPerBackendConcurrent === DEFAULT_MAX_PER_BACKEND_CONCURRENT &&
    settings.maxGlobalConcurrent === DEFAULT_MAX_GLOBAL_CONCURRENT,
  );

  const onChangePerBackend = (nextPerBackend: number) => {
    if (!settings) return;
    const nextGlobal = nextPerBackend > settings.maxGlobalConcurrent ? nextPerBackend : settings.maxGlobalConcurrent;
    void save({ maxPerBackendConcurrent: nextPerBackend, maxGlobalConcurrent: nextGlobal });
  };

  const onChangeGlobal = (nextGlobal: number) => {
    void save({ maxGlobalConcurrent: nextGlobal });
  };

  return (
    <PageSection
      title="成员并发"
      desc={`同时运行的成员数量，可设 ${CONCURRENCY_LIMIT_MIN} 到 ${CONCURRENCY_LIMIT_MAX}，改完立即生效。`}
      testId="settings-concurrency"
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || !settings || isDefault}
          data-testid="concurrency-reset"
          onClick={() => void save(DEFAULT_CONFIG)}
          className="shrink-0"
        >
          <RotateCcw className="size-3.5" />
          恢复默认
        </Button>
      }
    >
      <ListGroup>
        <LimitRow
          id="concurrency-per-backend"
          title="单引擎并发上限"
          description={`同一引擎最多同时运行的成员数，各任务的主控按同样的数单独计算（默认 ${DEFAULT_MAX_PER_BACKEND_CONCURRENT}）。`}
          value={settings?.maxPerBackendConcurrent ?? null}
          disabled={busy}
          onChange={onChangePerBackend}
        />
        <LimitRow
          id="concurrency-global"
          title="全局成员并发上限"
          description={`所有引擎合计最多同时运行的成员数，不含主控（默认 ${DEFAULT_MAX_GLOBAL_CONCURRENT}）。`}
          value={settings?.maxGlobalConcurrent ?? null}
          disabled={busy}
          onChange={onChangeGlobal}
        />
      </ListGroup>

      {settings && settings.maxPerBackendConcurrent > settings.maxGlobalConcurrent && (
        <p className="text-xs text-muted-foreground" data-testid="concurrency-cap-hint">
          提示：当前全局成员并发上限（{settings.maxGlobalConcurrent}）低于单引擎上限（{settings.maxPerBackendConcurrent}
          ），成员实际总数仍受全局上限约束。
        </p>
      )}
    </PageSection>
  );
}
