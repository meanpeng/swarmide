import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BACKEND_LABEL, type PermissionSettings, type PermissionSettingsPatch } from '@swarmide/shared';
import { Badge, Button, Input, ListGroup, PageSection, Switch } from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { errorMessage } from './shared';

const THRESHOLD_OPTIONS = [
  { value: 0.8, label: '0.80（宽松）' },
  { value: 0.85, label: '0.85（推荐）' },
  { value: 0.9, label: '0.90（严格）' },
  { value: 0.95, label: '0.95（极严）' },
] as const;

/** One plain sentence; the exact rules, which matter for a security setting, stay one click away. */
function Explained({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <div className="text-xs leading-relaxed text-muted-foreground">
      {summary}
      <details className="mt-0.5">
        <summary className="w-fit cursor-pointer list-none underline underline-offset-4 hover:text-foreground [&::-webkit-details-marker]:hidden">
          详细规则
        </summary>
        <p className="mt-1">{children}</p>
      </details>
    </div>
  );
}

export function PermissionNoiseSettings() {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [settings, setSettings] = useState<PermissionSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [testingAi, setTestingAi] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!client) return;
    let cancelled = false;
    void ctl.settings
      .getPermissionSettings()
      .then((s) => {
        if (!cancelled) setSettings(s);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, ctl]);

  const update = useCallback(
    async (patch: PermissionSettingsPatch) => {
      if (!client) return null;
      setBusy(true);
      try {
        const next = await ctl.settings.setPermissionSettings(patch);
        setSettings(next);
        return next;
      } catch (err) {
        pushNotice('error', `保存权限降噪设置失败：${errorMessage(err)}`, null);
        return null;
      } finally {
        setBusy(false);
      }
    },
    [client, ctl, pushNotice],
  );

  const saveApiKey = async () => {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) return;
    if (await update({ aiAutoApproval: { apiKey: trimmed, enabled: true } })) {
      setApiKeyDraft('');
      setTestResult(null);
      pushNotice('info', 'TypeSafe API Key 已保存到本地配置，并已开启 AI 灰区自动审批。', null);
    }
  };

  const clearApiKey = async () => {
    const next = await update({ aiAutoApproval: { apiKey: null } });
    if (next) {
      setApiKeyDraft('');
      setTestResult(null);
      pushNotice(
        'info',
        next.aiAutoApproval.hasApiKey
          ? '已清除本地保存的 Key，当前回退使用环境变量 TYPESAFE_API_KEY。'
          : '已清除本地保存的 TypeSafe API Key。',
        null,
      );
    }
  };

  const runTestAi = async () => {
    if (!client) return;
    setTestingAi(true);
    setTestResult(null);
    try {
      const candidate = apiKeyDraft.trim();
      const res = await ctl.settings.testPermissionAi(candidate ? { apiKey: candidate } : {});
      setTestResult(
        res.ok
          ? { ok: true, text: `连接正常（${res.model ?? 'jev-latest'} · ${res.latencyMs}ms）` }
          : { ok: false, text: `连接失败：${res.error ?? '未知错误'}` },
      );
    } catch (err) {
      setTestResult({ ok: false, text: `连接失败：${errorMessage(err)}` });
    } finally {
      setTestingAi(false);
    }
  };

  if (!settings) return null;
  const ai = settings.aiAutoApproval;

  return (
    <PageSection
      title="减少审批弹窗"
      desc="少弹窗而不放宽底线：推送、递归删除、读写凭证、网络外发等硬门禁永远需要你确认。"
      testId="permission-noise-settings"
    >
      <ListGroup>
        {(['claude-code'] as const).map((backend) => (
          <div key={backend} className="flex items-start justify-between gap-4 px-4 py-3.5">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5 text-ui font-medium text-foreground">
                <span>{BACKEND_LABEL[backend]}：主控沙箱</span>
                <span className="text-xs font-normal text-muted-foreground">主控为自动编辑时生效</span>
                {settings.sandboxAvailable[backend] !== true && (
                  <Badge variant="warning" className="rounded-sm">
                    本机沙箱不可用：主控回退为逐条审批，可写成员无法使用该后端
                  </Badge>
                )}
              </div>
              <Explained summary="命令只能写工作树和临时目录，默认不能读凭证、不能联网，越界时仍会问你。">
                主控的命令在系统沙箱里运行：只能写工作树与临时目录，不能读 ~/.ssh 等凭证，默认不能联网，脚本、heredoc、npm run
                不再逐条弹窗。沙箱拦下后要求「沙箱外执行」或联网时仍会弹窗确认。成员始终在沙箱内运行，不受此开关影响：被拦下的命令由成员申请、主控决定。修改后下一回合生效。
              </Explained>
            </div>
            <Switch
              className="mt-0.5"
              checked={settings.sandboxFallback[backend] !== false}
              disabled={busy}
              data-testid={`sandbox-fallback-${backend}`}
              aria-label={`${BACKEND_LABEL[backend]} 主控沙箱`}
              onCheckedChange={(checked) => void update({ sandboxFallback: { [backend]: checked } })}
            />
          </div>
        ))}

        <div className="flex items-start justify-between gap-4 px-4 py-3.5">
          <div className="space-y-0.5">
            <div className="text-ui font-medium text-foreground">无沙箱时：自动放行未被改动的项目验证脚本</div>
            <Explained summary="沙箱不可用时，测试、类型检查等项目脚本不再逐条询问。">
              适用于主控沙箱关闭或本机沙箱不可用时的自动编辑主控：<code className="font-mono">npm test</code>、
              <code className="font-mono">npm run typecheck/lint/build</code>、<code className="font-mono">npx tsc --noEmit</code>、
              <code className="font-mono">node --test</code> 等，且 package.json
              里的脚本体不含联网、推送、删除、提权，并且自任务开始后没有被改动过。
            </Explained>
          </div>
          <Switch
            className="mt-0.5"
            checked={settings.projectScripts}
            disabled={busy}
            data-testid="project-scripts-toggle"
            aria-label="自动放行未被改动的项目验证脚本"
            onCheckedChange={(checked) => void update({ projectScripts: checked })}
          />
        </div>

        <div className="space-y-3 px-4 py-3.5" data-testid="ai-auto-approval-section">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5 text-ui font-medium text-foreground">
                <span>AI 灰区自动审批</span>
                <span className="text-xs font-normal text-muted-foreground">TypeSafe Jev · 自动编辑模式下生效</span>
                <Badge variant={ai.hasApiKey ? 'success' : 'warning'} className="rounded-sm" data-testid="ai-key-status">
                  {ai.hasApiKey
                    ? `${ai.apiKeySource === 'stored' ? '已配置 · 本地保存' : '已配置 · 环境变量'}${ai.apiKeyHint ? ` (${ai.apiKeyHint})` : ''}`
                    : '未配置 API Key'}
                </Badge>
              </div>
              <Explained summary="规则判断不了的命令交给 AI 评分，全部达标才放行一次，其余仍会问你。">
                当规则无法静态放行灰区命令（如 <code className="font-mono">node -e</code>、<code className="font-mono">python3 -c</code>
                、变量展开、heredoc）时，调用 TypeSafe System One（<code className="font-mono">jev-latest</code>
                ）做多维度安全评分；所有维度同时达到阈值才单次放行，硬门禁与沙箱外执行永不走 AI，超时或异常自动回退弹窗确认。
              </Explained>
            </div>
            <Switch
              className="mt-0.5"
              checked={ai.enabled}
              disabled={busy}
              data-testid="ai-auto-approval-toggle"
              aria-label="AI 灰区自动审批"
              onCheckedChange={(checked) => void update({ aiAutoApproval: { enabled: checked } })}
            />
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                value={apiKeyDraft}
                onChange={(e) => setApiKeyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                  if (e.key === 'Enter' && apiKeyDraft.trim()) void saveApiKey();
                }}
                disabled={busy}
                placeholder={
                  ai.hasApiKey
                    ? `已配置（${ai.apiKeyHint ?? '••••••'}），输入新 Key 可覆盖`
                    : '输入 TypeSafe API Key（apikey_...）或设置环境变量 TYPESAFE_API_KEY'
                }
                data-testid="ai-api-key-input"
                className="min-w-[240px] flex-1 text-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={busy || !apiKeyDraft.trim()}
                onClick={() => void saveApiKey()}
                data-testid="ai-api-key-save"
              >
                保存 Key
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || testingAi || (!apiKeyDraft.trim() && !ai.hasApiKey)}
                onClick={() => void runTestAi()}
                data-testid="ai-api-key-test"
              >
                {testingAi ? '测试中…' : '测试连接'}
              </Button>
              {ai.apiKeySource === 'stored' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void clearApiKey()}
                  data-testid="ai-api-key-clear"
                  className="text-muted-foreground hover:border-destructive-line hover:text-destructive-subtle-foreground"
                >
                  清除
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <label className="inline-flex items-center gap-1.5">
                <span>放行安全阈值：</span>
                <select
                  value={ai.threshold}
                  disabled={busy}
                  data-testid="ai-threshold-select"
                  onChange={(e) => void update({ aiAutoApproval: { threshold: Number(e.target.value) } })}
                  className="rounded-md border border-input bg-background px-2 py-0.5 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  {THRESHOLD_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                  {!THRESHOLD_OPTIONS.some((opt) => opt.value === ai.threshold) && (
                    <option value={ai.threshold}>{ai.threshold.toFixed(2)}（自定义）</option>
                  )}
                </select>
              </label>
              {testResult && (
                <span
                  data-testid="ai-test-result"
                  className={
                    testResult.ok ? 'font-medium text-success-subtle-foreground' : 'font-medium text-destructive-subtle-foreground'
                  }
                >
                  {testResult.text}
                </span>
              )}
            </div>
          </div>
        </div>
      </ListGroup>
      <p className="text-xs text-muted-foreground" data-testid="agy-full-access-note">
        Antigravity 成员单独开启「完全放行」时，部分操作仍可能要求确认。主控开启时会使用免审批会话。
      </p>
    </PageSection>
  );
}
