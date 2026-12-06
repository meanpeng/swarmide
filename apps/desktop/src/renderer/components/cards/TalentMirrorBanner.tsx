import { useState } from 'react';
import { FileWarning, Loader2 } from 'lucide-react';
import type { RosterMirrorResolveResult, RosterMirrorStatus } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { errorText } from './talentShared';

type Strategy = 'import' | 'overwrite';

function describeResult(strategy: Strategy, res: RosterMirrorResolveResult): { text: string; ok: boolean } {
  if (strategy === 'overwrite') {
    return res.mirror.state === 'conflict'
      ? { text: res.mirror.message || '重建镜像后仍检测到冲突，请稍后重试。', ok: false }
      : { text: '已用数据库内容重建 roster.md 受控区块。', ok: true };
  }
  const skipped = res.skipped.length ? `；${res.skipped.length} 处无法导入：${res.skipped.join('、')}` : '';
  return res.mirror.state === 'conflict'
    ? { text: `已导入 ${res.imported} 条手工修改${skipped}。仍有冲突，可改用「用数据库重建镜像」。`, ok: false }
    : { text: `已导入 ${res.imported} 条手工修改并重新生成镜像${skipped}。`, ok: true };
}

/** roster.md 受控区块被手工改动时的提示横幅：导入手工编辑或以数据库（唯一事实源）重建镜像。 */
export function TalentMirrorBanner({ mirror }: { mirror: RosterMirrorStatus }) {
  const { resolveTalentMirrorConflict } = useSwarmActions();
  const [busy, setBusy] = useState<Strategy | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; ok: boolean } | null>(null);

  const resolve = async (strategy: Strategy) => {
    if (busy) return;
    setBusy(strategy);
    setFeedback(null);
    try {
      setFeedback(describeResult(strategy, await resolveTalentMirrorConflict(strategy)));
    } catch (err) {
      setFeedback({ text: errorText(err), ok: false });
    } finally {
      setBusy(null);
    }
  };

  const conflict = mirror.state === 'conflict';
  if (!conflict && !feedback) return null;

  return (
    <div
      data-testid="talent-mirror-banner" data-state={mirror.state}
      className={conflict ? 'space-y-2 rounded-xl border border-warning/30 bg-warning/8 px-4 py-3' : 'rounded-xl border border-border px-4 py-2'}
    >
      {conflict && (
        <>
          <div className="flex items-start gap-2">
            <FileWarning className="mt-0.5 size-4 shrink-0 text-warning-subtle-foreground" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-ui font-semibold text-foreground">roster.md 的受控区块被手工修改</div>
              {mirror.message && <p data-testid="talent-mirror-message" className="text-xs leading-relaxed text-foreground/85">{mirror.message}</p>}
              <p className="text-xs leading-relaxed text-muted-foreground">
                为避免覆盖手工修改，镜像已暂停同步。人才库以数据库为准：可以把手工改动的实测摘要导入数据库，或直接用数据库内容重建镜像（会覆盖手工改动）。
              </p>
              <p className="truncate font-mono text-2xs text-muted-foreground" title={mirror.path}>{mirror.path}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => void resolve('import')} data-testid="talent-mirror-import">
              {busy === 'import' && <Loader2 className="size-3 animate-spin" />}导入手工编辑
            </Button>
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void resolve('overwrite')} data-testid="talent-mirror-overwrite">
              {busy === 'overwrite' && <Loader2 className="size-3 animate-spin" />}用数据库重建镜像
            </Button>
          </div>
        </>
      )}
      {feedback && (
        <p
          role={feedback.ok ? 'status' : 'alert'} data-testid="talent-mirror-feedback"
          className={feedback.ok ? 'text-xs text-success-subtle-foreground' : 'text-xs text-destructive-subtle-foreground'}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}
