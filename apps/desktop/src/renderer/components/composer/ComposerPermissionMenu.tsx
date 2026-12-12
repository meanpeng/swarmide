import { useState } from 'react';
import { Check, ChevronDown, Eye, Hand, PencilLine, ShieldAlert, ShieldCheck, type LucideIcon } from 'lucide-react';
import type { BackendKind, PermissionProfile, Seat } from '@swarmide/shared';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatPermissionLabel } from '../../lib/avatars';
import { useSwarmActions } from '../../store/SwarmContext';

const PERMISSION_OPTIONS: { value: PermissionProfile; label: string; desc: string; agyNote?: string; icon: LucideIcon }[] = [
  { value: 'read_only', label: '只读模式', desc: '只读取和检索，不改文件', icon: Eye },
  { value: 'ask', label: '每次确认', desc: '改文件、跑命令前都先问你', icon: Hand },
  { value: 'auto_edit', label: '自动编辑', desc: '工作区内的改动和沙箱命令自动放行，其余先问你', icon: PencilLine },
  {
    value: 'full_access',
    label: '完全放行',
    desc: '不再询问，直接执行（高风险，开启时需再确认一次）',
    agyNote: 'Antigravity 仍可能对个别操作要求确认',
    icon: ShieldAlert,
  },
];

/**
 * Permission profile of the active seat (or of the draft task when no seat is active). Members only get the profiles
 * they may run with; `full_access` asks for an explicit confirmation first.
 */
export function ComposerPermissionMenu({
  activeSeat,
  effectivePermission,
  backend,
}: {
  activeSeat: Pick<Seat, 'id' | 'role' | 'access'> | null;
  effectivePermission: PermissionProfile;
  backend: BackendKind;
}) {
  const { setSeatPermission, updateDraftConfig } = useSwarmActions();
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);
  const editingLeadPermission = !activeSeat || activeSeat.role === 'lead';
  const activePermOpt = PERMISSION_OPTIONS.find((o) => o.value === effectivePermission);
  const ActivePermIcon = activePermOpt?.icon ?? ShieldCheck;
  const permissionOptions = editingLeadPermission
    ? PERMISSION_OPTIONS
    : PERMISSION_OPTIONS.filter(
        (option) => option.value === 'read_only' || (activeSeat?.access === 'write' && option.value === 'auto_edit'),
      );
  const permTooltip =
    !editingLeadPermission && effectivePermission === 'auto_edit'
      ? '成员在沙箱内自动编辑，受限命令由主控裁决'
      : backend === 'antigravity' && activePermOpt?.agyNote
        ? `${activePermOpt.desc}（${activePermOpt.agyNote}）`
        : (activePermOpt?.desc ?? formatPermissionLabel(effectivePermission));

  const handlePickPermission = async (profile: PermissionProfile) => {
    setPermMenuOpen(false);
    if (profile === 'full_access') {
      setConfirmFullAccess(true);
      return;
    }
    if (activeSeat) await setSeatPermission(activeSeat.id, profile);
    else updateDraftConfig({ permission: profile });
  };

  return (
    <>
      <DropdownMenu open={permMenuOpen} onOpenChange={setPermMenuOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <ActivePermIcon
                  className={cn(
                    'size-3.5',
                    effectivePermission === 'full_access' ? 'text-destructive-subtle-foreground' : 'text-muted-foreground',
                  )}
                />
                <span>{formatPermissionLabel(effectivePermission)}</span>
                <ChevronDown className="size-3 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{permTooltip}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-[320px] p-1.5">
          {permissionOptions.map((opt) => {
            const selected = effectivePermission === opt.value;
            return (
              <DropdownMenuItem
                key={opt.value}
                onSelect={() => void handlePickPermission(opt.value)}
                className={cn('flex-col items-start gap-0.5 rounded-md px-2.5 py-2', selected && 'bg-accent')}
              >
                <div className="flex w-full items-center justify-between text-xs font-medium text-foreground">
                  <span className="flex items-center gap-2">
                    <opt.icon
                      className={cn(
                        'size-3.5',
                        opt.value === 'full_access' ? 'text-destructive-subtle-foreground' : 'text-muted-foreground',
                      )}
                    />
                    {opt.label}
                  </span>
                  {selected && <Check className="size-3.5 text-foreground" />}
                </div>
                <div className="pl-[22px] text-2xs leading-snug text-muted-foreground">
                  {!editingLeadPermission && opt.value === 'auto_edit' ? '在沙箱内自动编辑，受限命令由主控裁决' : opt.desc}
                  {backend === 'antigravity' && opt.agyNote ? ` · ${opt.agyNote}` : ''}
                </div>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={confirmFullAccess} onOpenChange={setConfirmFullAccess}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <div className="flex items-center gap-2 text-destructive-subtle-foreground">
              <ShieldAlert className="size-4 shrink-0" />
              <DialogTitle>确认开启「完全放行」？</DialogTitle>
            </div>
            <DialogDescription className="text-ui">
              开启后，主控可自动执行命令，包括修改工作区外文件、删除数据或访问网络。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirmFullAccess(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setConfirmFullAccess(false);
                if (activeSeat) void setSeatPermission(activeSeat.id, 'full_access', true);
                else updateDraftConfig({ permission: 'full_access' });
              }}
            >
              确认风险并开启
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
