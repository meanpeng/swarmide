import { useState } from 'react';
import { CheckCircle2, ChevronRight, RefreshCw, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react';
import { BACKEND_LABEL } from '@swarmide/shared';
import { Badge, Button, Card, Collapsible, CollapsibleContent, CollapsibleTrigger, Separator } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { BackendIcon } from '../lib/avatars';
import { QuotaCards } from './QuotaCards';
import { PermissionNoiseSettings } from './PermissionNoiseSettings';
import { KeybindingsSettings } from './KeybindingsSettings';

export function SettingsView() {
  const { refreshQuotas } = useSwarmActions();
  const { capabilities, quotas, runtimeInfo } = useShallowSwarm((s) => ({
    capabilities: s.capabilities, quotas: s.quotas, runtimeInfo: s.runtimeInfo,
  }));
  const [refreshing, setRefreshing] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <header className="drag-region flex h-[48px] shrink-0 select-none items-center justify-between gap-3 border-b border-border px-6">
        <h1 className="no-drag text-sm font-semibold text-foreground">设置</h1>
        <Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={async () => { setRefreshing(true); try { await refreshQuotas(); } finally { setRefreshing(false); } }} className="no-drag">
          <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />刷新额度
        </Button>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[860px] space-y-6">
          <section className="space-y-3" data-testid="settings-quota-section">
            <div>
              <h2 className="text-ui font-semibold text-foreground">订阅额度快照</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">各后端账户的实时用量与重置时间，直接复用本机登录态，不读取或转存凭证。</p>
            </div>
            <QuotaCards quotas={quotas} />
          </section>

          <PermissionNoiseSettings />
          <Separator />
          <KeybindingsSettings />
          <Separator />

          <Collapsible open={diagnosticsOpen} onOpenChange={setDiagnosticsOpen} data-testid="settings-diagnostics" className="rounded-xl border border-border bg-muted/30">
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" data-testid="settings-diagnostics-trigger" className="h-auto w-full justify-between gap-3 rounded-xl px-4 py-3 text-left font-normal hover:bg-accent/50">
                <div className="flex items-center gap-2">
                  <Wrench className="size-4 text-muted-foreground" />
                  <div>
                    <div className="text-ui font-semibold text-foreground">开发者诊断</div>
                    <div className="text-xs text-muted-foreground">本机编程工具能力检测（{capabilities.length} 个后端）与运行环境信息</div>
                  </div>
                </div>
                <ChevronRight className={`size-4 shrink-0 text-muted-foreground transition-transform ${diagnosticsOpen ? 'rotate-90' : ''}`} />
              </Button>
            </CollapsibleTrigger>

            <CollapsibleContent data-testid="settings-diagnostics-content" className="space-y-4 border-t border-border px-4 py-4">
              <div className="grid grid-cols-1 gap-3">
                {capabilities.map((cap) => (
                  <Card key={cap.backend} className="gap-3 rounded-xl bg-card p-4 shadow-none">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <BackendIcon backend={cap.backend} size={16} />
                        <span className="text-sm font-semibold text-foreground">{BACKEND_LABEL[cap.backend]}</span>
                        <Badge variant="outline" className="rounded-md font-mono">v{cap.cliVersion}</Badge>
                        {cap.protocolVersion && <span className="font-mono text-xs text-muted-foreground">{cap.protocolVersion}</span>}
                      </div>
                      <Badge variant="success"><CheckCircle2 className="size-3" />已就绪</Badge>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
                      <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                        <div className="text-2xs text-muted-foreground">只读保护</div>
                        <div className="mt-0.5 flex items-center gap-1 font-medium text-foreground">
                          {cap.readOnlyEnforcement === 'cli' ? <><ShieldCheck className="size-3.5 text-success-subtle-foreground" /><span>工具原生限制</span></>
                            : cap.readOnlyEnforcement === 'host_only' ? <><ShieldAlert className="size-3.5 text-warning-subtle-foreground" /><span className="text-warning-subtle-foreground">由应用审批拦截</span></>
                              : <><ShieldAlert className="size-3.5 text-destructive-subtle-foreground" /><span className="text-destructive-subtle-foreground">无只读保障</span></>}
                        </div>
                      </div>
                      <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                        <div className="text-2xs text-muted-foreground">回合中插话</div>
                        <div className="mt-0.5 font-medium text-foreground">{cap.steer === 'native' ? '直接并入当前回合' : cap.steer === 'queued_next_turn' ? '排队至下一回合' : '不支持'}</div>
                      </div>
                      <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                        <div className="text-2xs text-muted-foreground">中断终止任务</div>
                        <div className="mt-0.5 font-medium text-foreground">{cap.interruptKillsTools ? '原生终止子进程' : '自动兜底清理'}</div>
                      </div>
                      <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5">
                        <div className="text-2xs text-muted-foreground">上下文压缩 / 扩展</div>
                        <div className="mt-0.5 font-medium text-foreground">{cap.compact === 'native' ? '原生压缩' : '摘要接力'} · {cap.mcpInjection ? '支持工具扩展' : '不支持工具扩展'}</div>
                      </div>
                      {cap.sandbox && (
                        <div className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5" data-testid={`sandbox-cap-${cap.backend}`}>
                          <div className="text-2xs text-muted-foreground">命令沙箱</div>
                          <div className={`mt-0.5 font-medium ${cap.sandbox === 'cli' ? 'text-success-subtle-foreground' : 'text-foreground'}`}>
                            {cap.sandbox === 'cli' ? '系统沙箱隔离' : '无沙箱，按策略审批'}
                          </div>
                        </div>
                      )}
                    </div>
                  </Card>
                ))}
              </div>
              {runtimeInfo && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
                  <span>Tutti v{runtimeInfo.appVersion} · {runtimeInfo.platform}</span>
                  <span className="font-mono text-2xs">{runtimeInfo.kernelEntryPath ?? '内置运行环境'}</span>
                </div>
              )}
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>
    </div>
  );
}
