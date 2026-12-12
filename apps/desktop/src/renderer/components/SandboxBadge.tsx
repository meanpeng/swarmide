import { ShieldCheck, ShieldQuestion } from 'lucide-react';
import type { BackendKind, PermissionProfile } from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { useSwarmSelector } from '../store/SwarmContext';

/** 如实标注该后端在「自动编辑」档位下有没有系统沙箱兜底（来自内核探测的 capabilities.sandbox）。 */
export function SandboxBadge({ backend, permission }: { backend: BackendKind; permission: PermissionProfile }) {
  const capabilities = useSwarmSelector((s) => s.capabilities);
  if (permission !== 'auto_edit') return null;
  const sandbox = capabilities.find((c) => c.backend === backend)?.sandbox;
  if (!sandbox) return null;
  const isCli = sandbox === 'cli';
  const Icon = isCli ? ShieldCheck : ShieldQuestion;
  return (
    <Badge
      variant={isCli ? 'success' : 'warning'}
      data-testid="sandbox-badge"
      title={
        isCli
          ? '命令在系统沙箱里运行：只能写工作树与临时目录、不能读凭证、默认不联网。沙箱内的命令不再逐条弹窗，只在回合结束汇总。'
          : '该后端没有可靠的系统沙箱：命令只能靠内核策略判断，未识别的命令会弹窗确认。'
      }
      className="rounded-md"
    >
      <Icon className="size-3 shrink-0" />
      {isCli ? '沙箱兜底' : '无沙箱，靠策略'}
    </Badge>
  );
}
