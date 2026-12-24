import { useMemo, useState } from 'react';
import {
  BarChart3,
  Bell,
  Cpu,
  FolderGit2,
  Gauge,
  Keyboard,
  RefreshCw,
  Search,
  ShieldQuestion,
  Wrench,
  Palette,
  type IconType,
} from '@/lib/icons';
import { BACKEND_LABEL, type EngineCapabilities } from '@swarmide/shared';
import { Button, Input, PageHeader, PageSection } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { BackendIcon } from '../lib/avatars';
import { QuotaCards } from './QuotaCards';
import { SendKeySetting } from './composer/SendKeySetting';
import { PermissionNoiseSettings } from './PermissionNoiseSettings';
import { AppearanceSettings, HiringModelsSettings, KeybindingsSettings, SubscriptionTierSettings } from './SettingsPanels';
import { CodexAccountsSettings } from './CodexAccountsSettings';
import { ConcurrencySettings } from './ConcurrencySettings';
import { AutoResumeSettings } from './AutoResumeSettings';
import { ProjectEnvironmentSettings } from './ProjectEnvironmentSettings';
import { NotificationSettings } from './NotificationSettings';

type CategoryId =
  | 'appearance'
  | 'notifications'
  | 'quota'
  | 'models'
  | 'concurrency'
  | 'environment'
  | 'permissions'
  | 'keybindings'
  | 'diagnostics';

/** keywords：该分类下各设置项标题，搜索框按它们过滤左侧分类。 */
const CATEGORIES: { id: CategoryId; label: string; icon: IconType; keywords: string[] }[] = [
  {
    id: 'quota',
    label: '订阅与额度',
    icon: BarChart3,
    keywords: ['Codex 账号', '多账号', '自动换号', '登录', '订阅额度快照', '订阅档位', '1X', '5X', '20X', '额度', '用量', '重置时间'],
  },
  { id: 'models', label: '招聘可用模型', icon: Cpu, keywords: ['招聘可用模型', '模型', 'Claude Code', 'Codex', 'Antigravity'] },
  {
    id: 'concurrency',
    label: '调度与恢复',
    icon: Gauge,
    keywords: [
      '成员并发',
      '并发',
      '并发上限',
      '单引擎并发上限',
      '全局成员并发上限',
      '槽位',
      '调度',
      '重启后自动续跑',
      '自动续跑',
      '任务恢复',
      '崩溃恢复',
    ],
  },
  {
    id: 'environment',
    label: '项目环境',
    icon: FolderGit2,
    keywords: ['项目环境', '初始化命令', '工作树', '本地文件', '依赖', '虚拟环境', '.env', '试运行'],
  },
  {
    id: 'permissions',
    label: '权限与审批',
    icon: ShieldQuestion,
    keywords: ['减少审批弹窗', '权限', '审批', '主控沙箱', 'AI 灰区自动审批', 'API Key'],
  },
  {
    id: 'notifications',
    label: '系统通知',
    icon: Bell,
    keywords: ['系统通知', '通知', '提醒', '提问', '合入确认', '回合结束', '静音', '提示音'],
  },
  { id: 'appearance', label: '外观', icon: Palette, keywords: ['外观', '主题', '深色', '浅色', '暗色', '跟随系统'] },
  { id: 'keybindings', label: '快捷键', icon: Keyboard, keywords: ['快捷键', '命令面板'] },
  {
    id: 'diagnostics',
    label: '开发者诊断',
    icon: Wrench,
    keywords: ['日志', '开发者诊断', '能力检测', '运行环境', '只读保护', '命令沙箱'],
  },
];

type Fact = { text: string; tone?: string };

const READ_ONLY: Record<EngineCapabilities['readOnlyEnforcement'], Fact> = {
  cli: { text: '工具原生限制' },
  host_only: { text: '由应用审批拦截', tone: 'text-warning-subtle-foreground' },
  none: { text: '无只读保障', tone: 'text-destructive-subtle-foreground' },
};
const STEER: Record<EngineCapabilities['steer'], string> = { native: '并入当前回合', queued_next_turn: '排到下一回合', none: '不支持' };

/** What differs between the local tools, one row per ability so they can be compared across. */
const CAPABILITY_ROWS: { label: string; testId?: string; of: (cap: EngineCapabilities) => Fact }[] = [
  { label: '只读保护', of: (c) => READ_ONLY[c.readOnlyEnforcement] },
  {
    label: '命令沙箱',
    testId: 'sandbox-cap',
    of: (c) => ({ text: c.sandbox === 'cli' ? '系统沙箱隔离' : c.sandbox === 'none' ? '无沙箱，按策略审批' : '未知' }),
  },
  { label: '回合中插话', of: (c) => ({ text: STEER[c.steer] }) },
  { label: '中断时结束子进程', of: (c) => ({ text: c.interruptKillsTools ? '工具自带' : '由应用清理' }) },
  { label: '上下文压缩', of: (c) => ({ text: c.compact === 'native' ? '工具自带' : '摘要接力' }) },
  { label: '工具扩展', of: (c) => ({ text: c.mcpInjection ? '支持' : '不支持' }) },
];

function CapabilityTable({ capabilities }: { capabilities: EngineCapabilities[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full table-fixed text-left text-ui">
        <thead>
          <tr>
            <td />
            {capabilities.map((cap) => (
              <th key={cap.backend} scope="col" className="px-2 pb-2.5 font-medium">
                <span className="flex items-center gap-2">
                  <BackendIcon backend={cap.backend} size={15} />
                  {BACKEND_LABEL[cap.backend]}
                  <span className="text-xs font-normal text-muted-foreground" title={cap.protocolVersion ?? undefined}>
                    {cap.cliVersion}
                  </span>
                </span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {CAPABILITY_ROWS.map(({ label, testId, of }) => (
            <tr key={label} className="border-t border-border">
              <th scope="row" className="py-2.5 pr-2 font-normal text-muted-foreground">
                {label}
              </th>
              {capabilities.map((cap) => {
                const fact = of(cap);
                return (
                  <td key={cap.backend} data-testid={testId && `${testId}-${cap.backend}`} className={cn('px-2 py-2.5', fact.tone)}>
                    {fact.text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SettingsView() {
  const { refreshQuotas, pushNotice } = useSwarmActions();
  const { capabilities, quotas, runtimeInfo } = useShallowSwarm((s) => ({
    capabilities: s.capabilities,
    quotas: s.quotas,
    runtimeInfo: s.runtimeInfo,
  }));
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await refreshQuotas();
    } finally {
      setRefreshing(false);
    }
  };
  const [active, setActive] = useState<CategoryId>('quota');
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? CATEGORIES.filter((c) => [c.label, ...c.keywords].some((k) => k.toLowerCase().includes(q))) : CATEGORIES;
  }, [query]);
  const current = visible.find((c) => c.id === active) ?? visible[0];

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <PageHeader title="设置" />

      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="设置分类"
          data-testid="settings-nav"
          className="flex w-[220px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-border p-2.5"
        >
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索设置"
              aria-label="搜索设置"
              data-testid="settings-search"
              className="h-8 pl-8 text-xs"
            />
          </div>
          {visible.map(({ id, label, icon: Icon }) => {
            const on = current?.id === id;
            return (
              <button
                key={id}
                type="button"
                data-testid={`settings-nav-${id}`}
                aria-current={on ? 'page' : undefined}
                onClick={() => setActive(id)}
                className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-ui transition-colors ${on ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
              >
                <Icon className="size-4 shrink-0" />
                {label}
              </button>
            );
          })}
          {visible.length === 0 && (
            <div className="px-2.5 py-2 text-xs text-muted-foreground" data-testid="settings-search-empty">
              没有匹配的设置项
            </div>
          )}
        </nav>

        <div className="flex-1 overflow-y-auto px-6 py-6" data-testid="settings-content">
          <div className="mx-auto max-w-[760px] space-y-6">
            {current?.id === 'quota' && (
              <>
                <PageSection
                  title="剩余额度"
                  testId="settings-quota-section"
                  action={
                    <Button type="button" variant="ghost" size="sm" disabled={refreshing} onClick={() => void refresh()}>
                      <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                      刷新额度
                    </Button>
                  }
                >
                  <QuotaCards quotas={quotas} />
                </PageSection>
                <CodexAccountsSettings />
                <SubscriptionTierSettings />
              </>
            )}
            {current?.id === 'models' && <HiringModelsSettings />}
            {current?.id === 'concurrency' && (
              <>
                <ConcurrencySettings />
                <AutoResumeSettings />
              </>
            )}
            {current?.id === 'environment' && <ProjectEnvironmentSettings />}
            {current?.id === 'permissions' && <PermissionNoiseSettings />}
            {current?.id === 'notifications' && <NotificationSettings />}
            {current?.id === 'appearance' && <AppearanceSettings />}
            {current?.id === 'keybindings' && (
              <>
                <SendKeySetting />
                <KeybindingsSettings />
              </>
            )}
            {current?.id === 'diagnostics' && (
              <PageSection title="开发者诊断" desc="本机编程工具各自支持什么。" testId="settings-diagnostics" className="space-y-4">
                <div data-testid="settings-diagnostics-content" className="space-y-4">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      try {
                        const err = await window.swarmDesktop?.openLogs?.();
                        if (err !== '') pushNotice('error', err || '无法打开日志文件夹');
                      } catch {
                        pushNotice('error', '无法打开日志文件夹');
                      }
                    }}
                  >
                    打开日志文件夹
                  </Button>
                  <CapabilityTable capabilities={capabilities} />
                  {runtimeInfo && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                      <span>
                        Tutti v{runtimeInfo.appVersion} · {runtimeInfo.platform}
                      </span>
                      <span className="break-all">{runtimeInfo.kernelEntryPath ?? '内置运行环境'}</span>
                    </div>
                  )}
                </div>
              </PageSection>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
