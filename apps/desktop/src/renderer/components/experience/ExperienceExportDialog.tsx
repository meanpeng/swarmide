import { useEffect, useState } from 'react';
import { CheckCircle2, Download, FolderOpen, Loader2 } from 'lucide-react';
import type { ExperienceExportResult } from '@swarmide/shared';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { errorMessage } from '../shared';

const DEFAULT_EXPORT_SUBDIR = '.swarmide/experience';

export function ExperienceExportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { exportExperiences, pushNotice } = useSwarmActions();
  const [targetSubdir, setTargetSubdir] = useState(DEFAULT_EXPORT_SUBDIR);
  const [exporting, setExporting] = useState(false);
  const [result, setResult] = useState<ExperienceExportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openDirError, setOpenDirError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTargetSubdir(DEFAULT_EXPORT_SUBDIR);
    setExporting(false);
    setResult(null);
    setError(null);
    setOpenDirError(null);
  }, [open]);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (exporting) return;
    const trimmed = targetSubdir.trim();
    if (!trimmed) {
      setError('请填写导出目标相对目录');
      return;
    }
    setExporting(true);
    setError(null);
    setResult(null);
    try {
      const res = await exportExperiences({ targetSubdir: trimmed });
      setResult(res);
      pushNotice('info', `已导出 ${res.exportedEntries} 条经验到 ${res.relativeDir}（共 ${res.files.length} 个文件）。`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const handleOpenExportDir = async () => {
    if (!result) return;
    setOpenDirError(null);
    if (!window.swarmDesktop?.openInFinder) {
      setOpenDirError('当前运行环境不支持直接打开本地文件夹，请手动前往目标路径查看。');
      return;
    }
    const res = await window.swarmDesktop.openInFinder(result.exportDir);
    if (!res.ok) setOpenDirError(res.error ?? '打开导出目录失败');
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!exporting) onOpenChange(next);
      }}
    >
      <DialogContent data-testid="experience-export-dialog" className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Download className="size-4 text-muted-foreground" />
            <span>导出经验到项目目录</span>
          </DialogTitle>
          <DialogDescription>
            项目经验默认保存在本地私有空间，不会改动你的代码仓库。确认导出后，会将生效中的经验生成为 Markdown
            文件写入目标子目录，方便团队通过 Git 共享。
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleExport(e)} className="space-y-3.5">
          <div className="space-y-1.5">
            <label htmlFor="exp-export-subdir" className="text-xs font-medium text-foreground">
              目标子目录（相对于当前项目根目录）
            </label>
            <Input
              id="exp-export-subdir"
              data-testid="exp-export-subdir-input"
              value={targetSubdir}
              disabled={exporting}
              onChange={(e) => setTargetSubdir(e.target.value)}
              placeholder={DEFAULT_EXPORT_SUBDIR}
              className="font-mono text-xs"
            />
            <p className="text-2xs text-muted-foreground">
              为避免覆盖手工文档，若目标目录存在非本工具生成的同名文件，导出会被安全拦截并提示。
            </p>
          </div>
          {error && (
            <Alert variant="destructive" data-testid="exp-export-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {result && (
            <Alert variant="success" data-testid="exp-export-result">
              <CheckCircle2 className="size-4" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <AlertTitle>
                  导出成功 · 共 {result.files.length} 个文件（{result.exportedEntries} 条经验）
                </AlertTitle>
                <AlertDescription className="space-y-1">
                  <div className="break-all font-mono text-2xs text-foreground">{result.relativeDir}</div>
                  {result.files.length > 0 && (
                    <ul className="max-h-[120px] space-y-0.5 overflow-y-auto font-mono text-2xs">
                      {result.files.map((f) => (
                        <li key={f} className="truncate" title={f}>
                          {f}
                        </li>
                      ))}
                    </ul>
                  )}
                </AlertDescription>
                <div className="pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="exp-export-open-dir"
                    onClick={() => void handleOpenExportDir()}
                  >
                    <FolderOpen className="size-3.5" />
                    打开导出目录
                  </Button>
                </div>
                {openDirError && (
                  <p role="alert" className="text-2xs text-destructive-subtle-foreground">
                    {openDirError}
                  </p>
                )}
              </div>
            </Alert>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" disabled={exporting} onClick={() => onOpenChange(false)}>
              {result ? '完成' : '取消'}
            </Button>
            <Button type="submit" size="sm" disabled={exporting} data-testid="exp-export-submit">
              {exporting && <Loader2 className="size-3.5 animate-spin" />}
              {result ? '重新导出' : '确认导出'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
