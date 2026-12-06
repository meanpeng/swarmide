import { useMemo, useState } from 'react';
import { BookOpen, PenLine } from 'lucide-react';
import { BACKEND_LABEL, type FieldRecord } from '@swarmide/shared';
import { Badge, Button, Card, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { BackendIcon, SeatAvatar, formatEffortLabel, formatModelShortName, formatRuntimeLabel } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { WorkspaceExperienceTab } from './experience/WorkspaceExperienceTab';
import { TalentMirrorBanner } from './cards/TalentMirrorBanner';
import { ModelProfileCard } from './cards/ModelProfileCard';
import { FieldRecordList } from './cards/FieldRecordList';
import { UserFieldRecordForm } from './cards/UserFieldRecordForm';
import { candidateProfileKey } from './cards/talentShared';

export function RolesView() {
  const { selectTask, setFocusSeatId } = useSwarmActions();
  const { talent, fieldRecords, talentProfiles, tasks, snapshot } = useShallowSwarm((s) => ({
    talent: s.talent, fieldRecords: s.fieldRecords, talentProfiles: s.talentProfiles, tasks: s.tasks, snapshot: s.snapshot,
  }));
  const [tab, setTab] = useState<'talent' | 'active' | 'experience'>('talent');
  const [evalOpen, setEvalOpen] = useState(false);
  const [activeEvalOpen, setActiveEvalOpen] = useState(false);
  const currentTaskMembers = (snapshot?.seats ?? []).filter((s) => s.role === 'member' && s.lifecycle !== 'dismissed');
  const evaluationTask = snapshot?.task ?? null;
  const evaluableSeats = useMemo(() => snapshot?.seats ?? [], [snapshot]);

  // 内核也会为只有 roster.md 先验的候选模型生成空简历；有实测、画像或版本记录的才单独成卡。
  const profiles = useMemo(
    () => (talentProfiles?.profiles ?? [])
      .filter((p) => p.totals.records > 0 || p.latestRev > 0 || p.claims.some((c) => c.status !== 'archived'))
      .sort((a, b) => b.totals.records - a.totals.records || a.profileKey.localeCompare(b.profileKey)),
    [talentProfiles],
  );
  // 已有简历的模型不再在候选区重复展示；无简历数据时整体降级为原候选列表。
  const priorOnly = useMemo(() => {
    if (!profiles.length) return talent;
    const keys = new Set(profiles.map((p) => p.profileKey));
    return talent.filter((c) => !keys.has(candidateProfileKey(c.model.backend, c.model.modelId)));
  }, [talent, profiles]);
  const modelNameOf = useMemo(() => {
    const byKey = new Map(profiles.map((p) => [p.profileKey, p.prior?.name ?? formatModelShortName(p.canonicalModelId)]));
    return (rec: FieldRecord) =>
      (rec.profileKey ? byKey.get(rec.profileKey) : undefined) ??
      talent.find((t) => t.id === rec.candidateId)?.name ??
      (rec.modelId ? formatModelShortName(rec.modelId) : rec.candidateId);
  }, [profiles, talent]);

  return (
    <Tabs value={tab} onValueChange={(v) => setTab(v as 'talent' | 'active' | 'experience')} className="flex flex-1 flex-col gap-0 overflow-hidden bg-background">
      <header className="drag-region flex h-[48px] shrink-0 select-none items-center justify-between gap-3 border-b border-border px-6">
        <div className="no-drag flex items-center gap-4">
          <h1 className="text-sm font-semibold text-foreground">职位</h1>
          <TabsList>
            <TabsTrigger value="talent">人才库</TabsTrigger>
            <TabsTrigger value="active">任务在岗总览</TabsTrigger>
            <TabsTrigger value="experience">工作区经验</TabsTrigger>
          </TabsList>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[920px]">
          <TabsContent value="talent" className="mt-0 space-y-6">
            {talentProfiles && <TalentMirrorBanner mirror={talentProfiles.mirror} />}

            {evaluationTask && (
              <div className="flex items-center justify-between gap-3">
                <p className="text-2xs text-muted-foreground">主控不能评价自己的模型；你可以在这里为主控或任一成员补记实测评价。</p>
                <Button
                  type="button" variant={evalOpen ? 'secondary' : 'outline'} size="sm" className="shrink-0"
                  onClick={() => setEvalOpen((v) => !v)} data-testid="talent-open-user-eval"
                >
                  <PenLine className="size-3.5" />记录实测评价
                </Button>
              </div>
            )}
            {evaluationTask && evalOpen && (
              <UserFieldRecordForm taskId={evaluationTask.id} taskTitle={evaluationTask.title} seats={evaluableSeats} onClose={() => setEvalOpen(false)} />
            )}

            {profiles.length > 0 && (
              <section className="space-y-3" data-testid="roles-model-profiles">
                <div className="text-xs font-medium text-muted-foreground">模型简历 ({profiles.length})</div>
                <div className="space-y-3">
                  {profiles.map((p) => <ModelProfileCard key={p.profileKey} profile={p} fieldRecords={fieldRecords} />)}
                </div>
              </section>
            )}

            <section className="space-y-3" data-testid="roles-talent-grid">
              <div className="text-xs font-medium text-muted-foreground">
                {profiles.length > 0 ? `尚无实测的候选模型 (${priorOnly.length})` : `人才库候选模型 (${talent.length})`}
              </div>
              {priorOnly.length === 0 ? (
                profiles.length > 0 ? null : <div className="rounded-xl border border-dashed border-border py-8 text-center text-ui text-muted-foreground">人才库暂无候选模型</div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  {priorOnly.map((cand) => (
                    <Card key={cand.id} className="gap-2 rounded-xl p-4 shadow-none transition-colors hover:border-input">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <BackendIcon backend={cand.model.backend} size={15} />
                          <span className="truncate text-sm font-semibold text-foreground">{cand.name}</span>
                          {profiles.length > 0 && <Badge variant="muted">外部先验</Badge>}
                        </div>
                        {!cand.available && <Badge variant="muted">暂不可用</Badge>}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {BACKEND_LABEL[cand.model.backend]}<span className="mx-1.5 text-muted-foreground/50">·</span><span className="font-mono">{cand.model.modelId}</span>
                        {cand.model.effort && <><span className="mx-1.5 text-muted-foreground/50">·</span>推理强度 {formatEffortLabel(cand.model.effort)}</>}
                      </div>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-2.5 gap-y-1 pt-1 text-ui leading-relaxed">
                        <dt className="text-muted-foreground">擅长</dt><dd className="m-0 text-foreground"><MarkdownContent content={cand.strengths} inline /></dd>
                        <dt className="text-muted-foreground">短板</dt><dd className="m-0 text-muted-foreground"><MarkdownContent content={cand.weaknesses} inline /></dd>
                      </dl>
                    </Card>
                  ))}
                </div>
              )}
            </section>

            <section className="space-y-3" data-testid="roles-field-records">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><BookOpen className="size-3.5" /><span>历史实测记录 ({fieldRecords.length})</span></div>
              <FieldRecordList records={fieldRecords} modelNameOf={modelNameOf} />
            </section>
          </TabsContent>

          <TabsContent value="active" className="mt-0 space-y-5">
            {snapshot && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-xs font-medium text-muted-foreground">当前任务「{snapshot.task.title}」在岗职位 ({currentTaskMembers.length})</div>
                  <Button
                    type="button" variant={activeEvalOpen ? 'secondary' : 'outline'} size="sm" className="h-7 shrink-0 text-xs"
                    onClick={() => setActiveEvalOpen((v) => !v)} data-testid="active-open-user-eval"
                  >
                    <PenLine className="size-3.5" />评价主控 / 成员
                  </Button>
                </div>
                {activeEvalOpen && (
                  <UserFieldRecordForm taskId={snapshot.task.id} taskTitle={snapshot.task.title} seats={evaluableSeats} onClose={() => setActiveEvalOpen(false)} />
                )}
                {currentTaskMembers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border py-8 text-center text-ui text-muted-foreground">当前任务为单聊状态，尚未雇佣协作成员</div>
                ) : (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {currentTaskMembers.map((seat) => {
                      const rt = formatRuntimeLabel(seat.runtime);
                      return (
                        <Card key={seat.id} onClick={() => { setFocusSeatId(seat.id); void selectTask(snapshot.task.id); }} className="cursor-pointer gap-2 rounded-xl p-3.5 shadow-none transition-colors hover:border-input">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <SeatAvatar handle={seat.handle} size={24} runtime={seat.runtime} />
                              <div>
                                <div className="text-ui font-semibold text-foreground">@{seat.handle}</div>
                                <div className="text-2xs text-muted-foreground">{formatModelShortName(seat.model.modelId)} · {BACKEND_LABEL[seat.model.backend]}</div>
                              </div>
                            </div>
                            <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-2xs font-medium ${rt.badgeClass}`}>
                              <span className={`size-1.5 rounded-full ${rt.dotClass}`} />{rt.text}
                            </span>
                          </div>
                          <div className="line-clamp-2 text-xs text-muted-foreground"><MarkdownContent content={seat.charter.responsibility} inline interactiveLinks={false} /></div>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            <section className="space-y-2.5">
              <div className="text-xs font-medium text-muted-foreground">各任务编队总览</div>
              <div className="space-y-2">
                {tasks.map((t) => (
                  <Card key={t.id} onClick={() => void selectTask(t.id)} className="cursor-pointer flex-row items-center justify-between gap-3 rounded-xl px-4 py-3 shadow-none transition-colors hover:border-input">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-ui font-medium text-foreground">{t.title}</span>
                        <Badge variant="muted">{t.status === 'active' ? '进行中' : t.status === 'completed' ? '已结束' : t.status}</Badge>
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        {t.memberHandles.length > 0 ? `已雇佣：${t.memberHandles.map((h) => `@${h}`).join('、')}` : '仅主控（未雇佣协作成员）'}
                      </div>
                    </div>
                    <div className="flex shrink-0 -space-x-1">{t.memberHandles.map((h) => <SeatAvatar key={h} handle={h} size={22} shape="circle" />)}</div>
                  </Card>
                ))}
              </div>
            </section>
          </TabsContent>

          <TabsContent value="experience" className="mt-0"><WorkspaceExperienceTab /></TabsContent>
        </div>
      </div>
    </Tabs>
  );
}
