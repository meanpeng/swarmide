import { useCallback, useEffect, useState } from 'react';
import type { RecoverySettings } from '@swarmide/shared';
import { ListGroup, PageSection, Switch } from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { errorMessage } from './shared';

const DEFAULT_SETTINGS: RecoverySettings = { autoResumeOnRestart: true };

/** 「重启后自动续跑」：控制应用退出、崩溃或重装后是否自动继续中断的任务回合。 */
export function AutoResumeSettings() {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [settings, setSettings] = useState<RecoverySettings | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void ctl.settings
      .getRecoverySettings()
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch(() => {
        if (alive) setSettings(DEFAULT_SETTINGS);
      });
    return () => {
      alive = false;
    };
  }, [client, ctl]);

  const toggle = useCallback(
    async (checked: boolean) => {
      if (!client) return;
      setBusy(true);
      try {
        setSettings(await ctl.settings.setRecoverySettings({ autoResumeOnRestart: checked }));
      } catch (err) {
        pushNotice('error', `保存重启后自动续跑设置失败：${errorMessage(err)}`, null);
      } finally {
        setBusy(false);
      }
    },
    [client, ctl, pushNotice],
  );

  return (
    <PageSection title="重启后自动续跑" desc="应用退出、崩溃或重装后重新打开时，自动继续中断的任务回合。" testId="settings-auto-resume">
      <ListGroup>
        <div className="flex items-start justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0 space-y-0.5">
            <div className="text-sm font-medium text-foreground">重启后自动续跑</div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              默认开启。续跑前会要求成员先核对已完成的操作和当前状态；若同一席位在续跑回合正常结束前再次中断，将自动停止并等待你处理。
            </p>
          </div>
          <Switch
            className="mt-0.5"
            checked={settings?.autoResumeOnRestart ?? true}
            disabled={busy || !settings}
            data-testid="auto-resume-on-restart-toggle"
            aria-label="重启后自动续跑"
            onCheckedChange={(checked) => void toggle(checked)}
          />
        </div>
      </ListGroup>
    </PageSection>
  );
}
