import { useState } from 'react';
import { BellRing } from 'lucide-react';
import { Button, PageSection, SegmentedControl, Switch } from '@/components/ui';
import {
  NOTIFICATION_DELIVERY_OPTIONS,
  sendTestNotification,
  updateNotificationSettings,
  useNotificationSettings,
  type NotificationEventCategory,
} from '../lib/notifications';

const EVENT_ROWS: readonly { key: NotificationEventCategory; label: string; desc: string }[] = [
  {
    key: 'questionsAndDecisions',
    label: '提问与待确认决策',
    desc: '主控向你提问、需要你决定的派工单及模型额度受阻',
  },
  {
    key: 'approvals',
    label: '工具与权限审批',
    desc: '命令执行、文件改动、沙箱外执行或联网请求需要你审批',
  },
  {
    key: 'mergeConfirmation',
    label: '合入确认与集成检查',
    desc: '集成分支已有待合入提交、集成检查完成或需要人工合入对账',
  },
  {
    key: 'turnEnded',
    label: '回合结束',
    desc: '任务本轮执行完毕并回到等待你输入状态',
  },
];

export function NotificationSettings() {
  const settings = useNotificationSettings();
  const [testFeedback, setTestFeedback] = useState<string | null>(null);

  const onTest = async () => {
    const ok = await sendTestNotification();
    setTestFeedback(ok ? '已发送测试通知；若未弹出，请检查系统通知权限设置。' : '当前运行环境不支持系统通知或发送失败。');
  };

  return (
    <PageSection
      title="系统通知"
      desc="在需要你介入或任务完成一轮时发送操作系统通知，点击通知可直接切回对应任务。设置保存在本机。"
      testId="settings-notifications"
      action={
        <Button type="button" variant="outline" size="sm" data-testid="notification-test-btn" onClick={onTest}>
          <BellRing className="size-3.5" />
          发送测试通知
        </Button>
      }
    >
      {testFeedback && (
        <div
          role="status"
          data-testid="notification-test-feedback"
          className="rounded-md border border-border bg-surface px-3 py-1.5 text-xs text-muted-foreground"
        >
          {testFeedback}
        </div>
      )}

      <div className="divide-y divide-border rounded-xl border border-border bg-card">
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div>
            <div className="text-sm font-medium text-foreground">启用系统通知</div>
            <div className="text-xs text-muted-foreground">关闭后不再向操作系统发送任何提醒</div>
          </div>
          <Switch
            checked={settings.enabled}
            data-testid="notification-master-switch"
            aria-label="启用系统通知"
            onCheckedChange={(enabled) => updateNotificationSettings({ enabled })}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div>
            <div className="text-sm font-medium text-foreground">触发时机</div>
            <div className="text-xs text-muted-foreground">默认仅在窗口未聚焦或后台任务触发时弹出，避免打扰当前视图</div>
          </div>
          <SegmentedControl
            label="通知触发时机"
            size="sm"
            value={settings.delivery}
            options={NOTIFICATION_DELIVERY_OPTIONS}
            onChange={(delivery) => updateNotificationSettings({ delivery })}
          />
        </div>

        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div>
            <div className="text-sm font-medium text-foreground">静音通知</div>
            <div className="text-xs text-muted-foreground">只显示系统横幅，不播放系统提示音</div>
          </div>
          <Switch
            checked={settings.silent}
            disabled={!settings.enabled}
            data-testid="notification-silent-switch"
            aria-label="静音通知"
            onCheckedChange={(silent) => updateNotificationSettings({ silent })}
          />
        </div>
      </div>

      <div className="divide-y divide-border rounded-xl border border-border bg-card">
        {EVENT_ROWS.map((row) => (
          <div key={row.key} className="flex items-center justify-between gap-3 px-4 py-2.5">
            <div>
              <div className="text-sm text-foreground">{row.label}</div>
              <div className="text-xs text-muted-foreground">{row.desc}</div>
            </div>
            <Switch
              checked={settings.events[row.key]}
              disabled={!settings.enabled}
              data-testid={`notification-event-${row.key}`}
              aria-label={row.label}
              onCheckedChange={(checked) => updateNotificationSettings({ events: { [row.key]: checked } })}
            />
          </div>
        ))}
      </div>
    </PageSection>
  );
}
