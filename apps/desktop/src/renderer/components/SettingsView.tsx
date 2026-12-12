import { useMemo, useState, type ReactNode } from 'react';
import {
  BarChart3,
  Bell,
  CheckCircle2,
  Cpu,
  Gauge,
  Keyboard,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  Wrench,
  Palette,
  type LucideIcon,
} from 'lucide-react';
import { BACKEND_LABEL } from '@swarmide/shared';
import { Badge, Button, Card, Input, PageHeader, PageSection } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { BackendIcon } from '../lib/avatars';
import { QuotaCards } from './QuotaCards';
import { PermissionNoiseSettings } from './PermissionNoiseSettings';
import { AppearanceSettings, HiringModelsSettings, KeybindingsSettings, SubscriptionTierSettings } from './SettingsPanels';
import { ConcurrencySettings } from './ConcurrencySettings';
import { NotificationSettings } from './NotificationSettings';

type CategoryId = 'appearance' | 'notifications' | 'quota' | 'models' | 'concurrency' | 'permissions' | 'keybindings' | 'diagnostics';

/** keywords：该分类下各设置项标题，搜索框按它们过滤左侧分类。 */
const CATEGORIES: { id: CategoryId; label: string; icon: LucideIcon; keywords: string[] }[] = [
  {
    id: 'quota',
    label: '订阅与额度',
    icon: BarChart3,
    keywords: ['订阅额度快照', '订阅档位', '1X', '5X', '20X', '额度', '用量', '重置时间'],
  },
  { id: 'models', label: '招聘可用模型', icon: Cpu, keywords: ['招聘可用模型', '模型', 'Claude Code', 'Codex', 'Antigravity'] },
  {
    id: 'concurrency',
    label: '成员并发',
    icon: Gauge,
    keywords: ['成员并发', '并发', '并发上限', '单引擎并发上限', '全局成员并发上限', '槽位', '调度'],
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
  { id: 'diagnostics', label: '开发者诊断', icon: Wrench, keywords: ['开发者诊断', '能力检测', '运行环境', '只读保护', '命令沙箱'] },
];

const CapTile = ({
  label,
  testId,
  valueClass = 'text-foreground',
  children,
}: {
  label: string;
  testId?: string;
  valueClass?: string;
  children: ReactNode;
}) => (
  <div className="rounded-md border border-border bg-surface px-2.5 py-1.5" data-testid={testId}>
    <div className="text-2xs text-muted-foreground">{label}</div>
    <div className={`mt-0.5 font-medium ${valueClass}`}>{children}</div>
  </div>
);

export function SettingsView() {
  const { refreshQuotas } = useSwarmActions();
  const { capabilities, quotas, runtimeInfo } = useShallowSwarm((s) => ({
    capabilities: s.capabilities,
    quotas: s.quotas,
    runtimeInfo: s.runtimeInfo,
  }));
  const [refreshing, setRefreshing] = useState(false);
  const [active, setActive] = useState<CategoryId>('quota');
  const [query, setQuery] = useState('');

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? CATEGORIES.filter((c) => [c.label, ...c.keywords].some((k) => k.toLowerCase().includes(q))) : CATEGORIES;
  }, [query]);
  const current = visible.find((c) => c.id === active) ?? visible[0];

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="设置"
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await refreshQuotas();
              } finally {
                setRefreshing(false);
              }
            }}
          >
            <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            刷新额度
          </Button>
        }
      />

      <div className="flex min-h-0 flex-1">
        <nav
          aria-label="设置分类"
          data-testid="settings-nav"
          className="flex w-[220px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-border p-3"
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
                className={`flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui transition-colors ${on ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}`}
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
                  title="订阅额度快照"
                  desc="各后端账户的实时用量与重置时间，直接复用本机登录态，不读取或转存凭证。"
                  testId="settings-quota-section"
                >
                  <QuotaCards quotas={quotas} />
                </PageSection>
                <SubscriptionTierSettings />
              </>
            )}
            {current?.id === 'models' && <HiringModelsSettings />}
            {current?.id === 'concurrency' && <ConcurrencySettings />}
            {current?.id === 'permissions' && <PermissionNoiseSettings />}
            {current?.id === 'notifications' && <NotificationSettings />}
            {current?.id === 'appearance' && <AppearanceSettings />}
            {current?.id === 'keybindings' && <KeybindingsSettings />}
            {current?.id === 'diagnostics' && (
              <PageSection
                title="开发者诊断"
                desc={`本机编程工具能力检测（${capabilities.length} 个后端）与运行环境信息`}
                testId="settings-diagnostics"
                className="space-y-4"
              >
                <div data-testid="settings-diagnostics-content" className="space-y-4">
                  <div className="grid grid-cols-1 gap-3">
                    {capabilities.map((cap) => (
                      <Card key={cap.backend} className="gap-3 rounded-xl bg-card p-4 shadow-none">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <BackendIcon backend={cap.backend} size={16} />
                            <span className="text-sm font-semibold text-foreground">{BACKEND_LABEL[cap.backend]}</span>
                            <Badge variant="outline" className="rounded-md font-mono">
                              v{cap.cliVersion}
                            </Badge>
                            {cap.protocolVersion && <span className="font-mono text-xs text-muted-foreground">{cap.protocolVersion}</span>}
                          </div>
                          <Badge variant="success">
                            <CheckCircle2 className="size-3" />
                            已就绪
                          </Badge>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                          <CapTile label="只读保护" valueClass="flex items-center gap-1 text-foreground">
                            {cap.readOnlyEnforcement === 'cli' ? (
                              <>
                                <ShieldCheck className="size-3.5 text-success-subtle-foreground" />
                                <span>工具原生限制</span>
                              </>
                            ) : cap.readOnlyEnforcement === 'host_only' ? (
                              <>
                                <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
                                <span className="text-warning-subtle-foreground">由应用审批拦截</span>
                              </>
                            ) : (
                              <>
                                <ShieldAlert className="size-3.5 text-destructive-subtle-foreground" />
                                <span className="text-destructive-subtle-foreground">无只读保障</span>
                              </>
                            )}
                          </CapTile>
                          <CapTile label="回合中插话">
                            {cap.steer === 'native' ? '直接并入当前回合' : cap.steer === 'queued_next_turn' ? '排队至下一回合' : '不支持'}
                          </CapTile>
                          <CapTile label="中断终止任务">{cap.interruptKillsTools ? '原生终止子进程' : '自动兜底清理'}</CapTile>
                          <CapTile label="上下文压缩 / 扩展">
                            {cap.compact === 'native' ? '原生压缩' : '摘要接力'} · {cap.mcpInjection ? '支持工具扩展' : '不支持工具扩展'}
                          </CapTile>
                          {cap.sandbox && (
                            <CapTile
                              label="命令沙箱"
                              testId={`sandbox-cap-${cap.backend}`}
                              valueClass={cap.sandbox === 'cli' ? 'text-success-subtle-foreground' : 'text-foreground'}
                            >
                              {cap.sandbox === 'cli' ? '系统沙箱隔离' : '无沙箱，按策略审批'}
                            </CapTile>
                          )}
                        </div>
                      </Card>
                    ))}
                  </div>
                  {runtimeInfo && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
                      <span>
                        Tutti v{runtimeInfo.appVersion} · {runtimeInfo.platform}
                      </span>
                      <span className="font-mono text-2xs">{runtimeInfo.kernelEntryPath ?? '内置运行环境'}</span>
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
