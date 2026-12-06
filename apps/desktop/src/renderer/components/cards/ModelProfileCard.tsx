import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, History, Loader2, RotateCcw } from 'lucide-react';
import {
  BACKEND_LABEL, PROFILE_CLAIM_KIND_LABEL, PROFILE_LIMITS, ROLE_CATEGORY_LABEL, formatLocalDateTime,
  type FieldRecord, type ModelProfileDetail, type ModelProfileSummary, type ProfileClaim, type ProfileClaimKind,
  type ProfileRevisionInfo,
} from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { BackendIcon, formatEffortLabel, formatModelShortName } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import { FieldRecordList } from './FieldRecordList';
import {
  CLAIM_STATUS_LABEL, confidenceBadge, errorText, formatMinutes, formatRatio, medianActiveMinutes, summarizeSlices,
} from './talentShared';

const FORMAL_KINDS: ProfileClaimKind[] = ['strengths', 'weaknesses', 'cautions'];
const ACTOR_LABEL: Record<ProfileRevisionInfo['actor'], string> = { user: '用户', lead: '主控提议', kernel: '系统' };

function MetricPill({ label, value, hint, testId }: { label: string; value: string; hint?: string; testId?: string }) {
  const insufficient = value === '样本不足';
  return (
    <div data-testid={testId} className="min-w-0 rounded-lg border border-border bg-muted/30 px-2.5 py-1.5">
      <div className="text-2xs text-muted-foreground">{label}</div>
      <div className={cn('truncate text-ui font-medium tabular-nums', insufficient ? 'text-muted-foreground' : 'text-foreground')}>{value}</div>
      {hint && <div className="truncate text-2xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function ClaimRow({ claim, evidence, missingEvidence, weak }: { claim: ProfileClaim; evidence: FieldRecord[]; missingEvidence: number; weak?: boolean }) {
  const [open, setOpen] = useState(false);
  const stale = claim.status === 'stale';
  return (
    <div data-testid={`profile-claim-${claim.id}`} data-status={claim.status} className="min-w-0">
      <button
        type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className="group flex w-full min-w-0 items-start gap-1.5 rounded-md px-1 py-0.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <ChevronRight aria-hidden="true" className={cn('mt-1 size-3 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className={cn('min-w-0 flex-1 text-ui', weak ? 'text-muted-foreground' : 'text-foreground', stale && 'text-muted-foreground')}>{claim.text}</span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {stale && <Badge variant="warning">已过时</Badge>}
          {claim.status === 'observation' && <Badge variant="muted">观察期</Badge>}
          {claim.scopeNote && <Badge variant={claim.scopeNote === '跨项目验证' ? 'success' : 'outline'}>{claim.scopeNote}</Badge>}
          <span className="text-2xs tabular-nums text-muted-foreground">{claim.distinctTasks} 个任务 · {claim.evidenceRecordIds.length} 条证据</span>
        </span>
      </button>
      {open && (
        <div data-testid={`profile-claim-evidence-${claim.id}`} className="ml-[18px] mt-1 space-y-1.5 border-l border-border pl-3">
          {stale && claim.lastEvidenceAt && (
            <p className="text-2xs text-muted-foreground">最近一次证据在 {formatLocalDateTime(claim.lastEvidenceAt)}，超过 {Math.round(PROFILE_LIMITS.STALE_AFTER_MS / 86_400_000)} 天没有新实测，需要复核。</p>
          )}
          {evidence.length > 0 ? <FieldRecordList records={evidence} compact /> : null}
          {missingEvidence > 0 && <p className="text-2xs text-muted-foreground">另有 {missingEvidence} 条证据不在已加载的实测记录中（可能已撤销），展开详情可加载更多。</p>}
        </div>
      )}
    </div>
  );
}

function SliceTable({ profile }: { profile: Pick<ModelProfileSummary, 'slices'> }) {
  if (!profile.slices.length) return <p className="text-2xs text-muted-foreground">暂无切片指标</p>;
  return (
    <div className="overflow-x-auto">
      <table data-testid="profile-slice-table" className="w-full min-w-[560px] text-left text-2xs tabular-nums">
        <thead className="text-muted-foreground">
          <tr className="border-b border-border">
            <th className="py-1 pr-2 font-medium">岗位类别</th>
            <th className="py-1 pr-2 font-medium">推理强度</th>
            <th className="py-1 pr-2 font-medium">记录 / 任务</th>
            <th className="py-1 pr-2 font-medium">首次通过</th>
            <th className="py-1 pr-2 font-medium">质量返工</th>
            <th className="py-1 pr-2 font-medium">真实阻断成立</th>
            <th className="py-1 font-medium">活跃工时</th>
          </tr>
        </thead>
        <tbody className="text-foreground">
          {profile.slices.map((s) => {
            const head = summarizeSlices([s]);
            return (
              <tr key={`${s.roleCategory}-${s.effort ?? 'default'}`} className="border-b border-border/60 last:border-0">
                <td className="py-1 pr-2">{ROLE_CATEGORY_LABEL[s.roleCategory]}</td>
                <td className="py-1 pr-2">{formatEffortLabel(s.effort) || '默认'}</td>
                <td className="py-1 pr-2">{s.records} / {s.distinctTasks}{s.mixedExcluded ? <span className="text-muted-foreground">（{s.mixedExcluded} 未计入）</span> : null}</td>
                <td className="py-1 pr-2">{formatRatio(head.firstPass)}</td>
                <td className="py-1 pr-2">{head.firstPass.den > 0 ? `${s.qualityReworkRounds} 轮` : '样本不足'}</td>
                <td className="py-1 pr-2">{formatRatio(head.blockersUpheld)}{s.blockersWaived ? <span className="text-muted-foreground">（豁免 {s.blockersWaived}）</span> : null}</td>
                <td className="py-1">{formatMinutes(s.activeWorkMinutes)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function RevisionList({ detail, onRolledBack }: { detail: ModelProfileDetail; onRolledBack: () => void }) {
  const { rollbackProfileRevision } = useSwarmActions();
  const [confirmRev, setConfirmRev] = useState<number | null>(null);
  const [busyRev, setBusyRev] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; ok: boolean } | null>(null);

  const rollback = async (rev: number) => {
    if (busyRev !== null) return;
    setBusyRev(rev);
    setFeedback(null);
    try {
      const res = await rollbackProfileRevision(detail.profileKey, rev);
      setFeedback({ text: `已回滚到 r${res.restoredFromRev} 的画像内容，并生成新版本 r${res.rev}。`, ok: true });
      setConfirmRev(null);
      onRolledBack();
    } catch (err) {
      setFeedback({ text: errorText(err), ok: false });
    } finally {
      setBusyRev(null);
    }
  };

  // 内核不为 r0 存快照，但允许回滚到 r0（清空画像），这里补一行初始状态。
  const revisions: Array<Omit<ProfileRevisionInfo, 'createdAt'> & { createdAt: number | null }> = [...detail.revisions].sort((a, b) => b.rev - a.rev);
  if (!revisions.length) return <p className="text-2xs text-muted-foreground">画像尚无历史版本</p>;
  if (detail.latestRev > 0 && !revisions.some((r) => r.rev === 0)) {
    revisions.push({ rev: 0, actor: 'kernel', note: '初始状态（无凝练画像）', taskId: null, proposalSeq: null, claimCount: 0, createdAt: null });
  }
  return (
    <div className="space-y-1.5">
      <ul data-testid="profile-revision-list" className="divide-y divide-border rounded-lg border border-border text-2xs">
        {revisions.map((r) => {
          const current = r.rev === detail.latestRev;
          return (
            <li key={r.rev} data-testid={`profile-revision-${r.rev}`} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2.5 py-1.5">
              <span className="font-mono font-semibold text-foreground">r{r.rev}</span>
              {current && <Badge variant="success">当前</Badge>}
              <span className="text-muted-foreground">{ACTOR_LABEL[r.actor]}</span>
              <span className="min-w-0 flex-1 truncate text-foreground" title={r.note}>{r.note || '—'}</span>
              <span className="tabular-nums text-muted-foreground">{r.claimCount} 条画像{r.createdAt !== null ? ` · ${formatLocalDateTime(r.createdAt)}` : ''}</span>
              {!current && (confirmRev === r.rev ? (
                <span className="flex items-center gap-1">
                  <Button type="button" size="sm" className="h-6 px-2 text-2xs" disabled={busyRev !== null} onClick={() => void rollback(r.rev)} data-testid={`profile-rollback-confirm-${r.rev}`}>
                    {busyRev === r.rev && <Loader2 className="size-3 animate-spin" />}确认回滚
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-2xs" disabled={busyRev !== null} onClick={() => setConfirmRev(null)}>取消</Button>
                </span>
              ) : (
                <Button
                  type="button" variant="outline" size="sm" className="h-6 px-2 text-2xs" disabled={busyRev !== null}
                  onClick={() => { setConfirmRev(r.rev); setFeedback(null); }} data-testid={`profile-rollback-${r.rev}`}
                >
                  <RotateCcw className="size-3" />回滚到此版本
                </Button>
              ))}
            </li>
          );
        })}
      </ul>
      {feedback && (
        <p role={feedback.ok ? 'status' : 'alert'} data-testid="profile-rollback-feedback" className={feedback.ok ? 'text-2xs text-success-subtle-foreground' : 'text-2xs text-destructive-subtle-foreground'}>
          {feedback.text}
        </p>
      )}
    </div>
  );
}

/** 模型简历卡：L2 客观指标（带分母）、L3 凝练画像（可溯源证据）、外部先验折叠区，以及按切片的详情与版本回滚。 */
export function ModelProfileCard({ profile, fieldRecords }: { profile: ModelProfileSummary; fieldRecords: FieldRecord[] }) {
  const { getTalentProfile } = useSwarmActions();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<ModelProfileDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const hasEvidence = profile.totals.records > 0;
  const [priorOpen, setPriorOpen] = useState(!hasEvidence);
  const reqRef = useRef(0);

  const loadDetail = useCallback(async () => {
    const id = ++reqRef.current;
    setLoading(true);
    setDetailError(null);
    try {
      const d = await getTalentProfile(profile.profileKey);
      if (reqRef.current === id) setDetail(d);
    } catch (err) {
      if (reqRef.current === id) setDetailError(errorText(err));
    } finally {
      if (reqRef.current === id) setLoading(false);
    }
  }, [getTalentProfile, profile.profileKey]);

  // 展开时加载详情；画像版本或记录数变化（撤销、回滚、新实测）后重新拉取。
  useEffect(() => {
    if (expanded) void loadDetail();
  }, [expanded, loadDetail, profile.latestRev, profile.totals.records, profile.updatedAt]);
  useEffect(() => () => { reqRef.current++; }, []);

  const head = useMemo(() => summarizeSlices(profile.slices), [profile.slices]);
  const badge = confidenceBadge(profile.confidence);
  const displayName = profile.prior?.name ?? formatModelShortName(profile.canonicalModelId);

  const recordById = useMemo(() => {
    const map = new Map<string, FieldRecord>();
    for (const r of fieldRecords) map.set(r.id, r);
    for (const r of detail?.recentRecords ?? []) if (!map.has(r.id)) map.set(r.id, r);
    return map;
  }, [fieldRecords, detail]);

  // 内核把超过 90 天无新证据的条款统一投影为 stale，原审批状态不可见，因此单独成区，不计入正式画像。
  const liveClaims = profile.claims.filter((c) => c.status !== 'archived');
  const formal = liveClaims.filter((c) => c.kind !== 'observations' && c.status === 'stable');
  const staleClaims = liveClaims.filter((c) => c.status === 'stale');
  const observing = liveClaims.filter((c) => !formal.includes(c) && !staleClaims.includes(c));
  const archivedCount = profile.claims.length - liveClaims.length;

  const renderClaim = (c: ProfileClaim, weak?: boolean) => {
    const evidence = c.evidenceRecordIds.map((id) => recordById.get(id)).filter((r): r is FieldRecord => Boolean(r));
    return <ClaimRow key={c.id} claim={c} evidence={evidence} missingEvidence={c.evidenceRecordIds.length - evidence.length} weak={weak} />;
  };

  const median = detail ? medianActiveMinutes(detail.recentRecords) : null;

  return (
    <Card data-testid={`model-profile-${profile.profileKey}`} className="gap-3 rounded-xl p-4 shadow-none">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <BackendIcon backend={profile.backend} size={15} />
            <span className="truncate text-sm font-semibold text-foreground">{displayName}</span>
            <Badge variant={badge.variant} data-testid="profile-confidence">{badge.label}</Badge>
          </div>
          <div className="text-2xs text-muted-foreground">
            {BACKEND_LABEL[profile.backend]}<span className="mx-1.5 text-muted-foreground/50">·</span><span className="font-mono">{profile.profileKey}</span>
            {profile.latestRev > 0 && <><span className="mx-1.5 text-muted-foreground/50">·</span>画像 r{profile.latestRev}</>}
          </div>
        </div>
        <Button
          type="button" variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}
          data-testid={`model-profile-toggle-${profile.profileKey}`} className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}{expanded ? '收起详情' : '切片与版本'}
        </Button>
      </div>

      <div data-testid="profile-metrics" className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <MetricPill
          label="有效任务" testId="metric-tasks"
          value={hasEvidence ? `${profile.totals.distinctTasks} 个任务` : '样本不足'}
          hint={hasEvidence ? `${profile.totals.records} 条记录 · ${profile.totals.distinctProjects} 个项目` : undefined}
        />
        <MetricPill
          label="质量首次通过" testId="metric-first-pass" value={formatRatio(head.firstPass)}
          hint={head.firstPass.den > 0 ? `质量返工 ${head.qualityReworkRounds} 轮` : undefined}
        />
        <MetricPill
          label="真实阻断成立" testId="metric-blockers" value={formatRatio(head.blockersUpheld)}
          hint={head.blockersWaived > 0 ? `另有豁免 ${head.blockersWaived} 条（不计入分母）` : undefined}
        />
        <MetricPill
          label="有效活跃工时" testId="metric-active"
          value={median && median.median !== null ? `中位 ${formatMinutes(median.median)}` : formatMinutes(head.activeWorkMinutes)}
          hint={median && median.median !== null
            ? `${median.samples} 个执行段（近 ${detail?.recentRecords.length ?? 0} 条记录）`
            : head.activeWorkMinutes !== null ? '累计，展开详情看中位数' : undefined}
        />
      </div>
      {head.mixedExcluded > 0 && (
        <p className="-mt-1 text-2xs text-muted-foreground">{head.mixedExcluded} 次交付因中途换模型或历史记录归属不清，未计入比率分母。</p>
      )}

      {(formal.length > 0 || observing.length > 0 || staleClaims.length > 0) ? (
        <div className="space-y-2" data-testid="profile-claims">
          {FORMAL_KINDS.map((kind) => {
            const list = formal.filter((c) => c.kind === kind);
            if (!list.length) return null;
            return (
              <div key={kind} className="space-y-0.5">
                <div className="text-2xs font-medium text-muted-foreground">{PROFILE_CLAIM_KIND_LABEL[kind]}</div>
                <div className="space-y-0.5">{list.map((c) => renderClaim(c))}</div>
              </div>
            );
          })}
          {observing.length > 0 && (
            <div data-testid="profile-observations" className="space-y-0.5 rounded-lg border border-dashed border-border px-2 py-1.5">
              <div className="text-2xs font-medium text-muted-foreground">观察中（尚未经你批准晋升为稳定画像，仅供参考；晋升至少需要 {PROFILE_LIMITS.STABLE_MIN_DISTINCT_TASKS} 个不同任务的证据）</div>
              <div className="space-y-0.5">
                {observing.map((c) => (
                  <div key={c.id} className="flex items-start gap-1">
                    {c.kind !== 'observations' && <Badge variant="muted" className="mt-1 shrink-0">{PROFILE_CLAIM_KIND_LABEL[c.kind]}</Badge>}
                    <div className="min-w-0 flex-1">{renderClaim(c, true)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {staleClaims.length > 0 && (
            <div data-testid="profile-stale-claims" className="space-y-0.5 rounded-lg border border-dashed border-warning/30 px-2 py-1.5">
              <div className="text-2xs font-medium text-muted-foreground">已过时（超过 {Math.round(PROFILE_LIMITS.STALE_AFTER_MS / 86_400_000)} 天没有新实测，需复核后再作参考）</div>
              <div className="space-y-0.5">
                {staleClaims.map((c) => (
                  <div key={c.id} className="flex items-start gap-1">
                    <Badge variant="muted" className="mt-1 shrink-0">{PROFILE_CLAIM_KIND_LABEL[c.kind]}</Badge>
                    <div className="min-w-0 flex-1">{renderClaim(c, true)}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {archivedCount > 0 && <p className="text-2xs text-muted-foreground">{archivedCount} 条已归档画像未显示，可在版本历史中回滚恢复。</p>}
        </div>
      ) : hasEvidence ? (
        <p className="text-2xs text-muted-foreground">已有实测记录，尚未形成凝练画像（需主控提议、你批准后写入）。</p>
      ) : null}

      {profile.prior && (
        <div data-testid="profile-prior" className="rounded-lg bg-muted/30">
          <button
            type="button" aria-expanded={priorOpen} onClick={() => setPriorOpen((v) => !v)} data-testid="profile-prior-toggle"
            className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-2xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 rounded-lg"
          >
            <ChevronRight aria-hidden="true" className={cn('size-3 transition-transform', priorOpen && 'rotate-90')} />
            外部先验（roster.md 原始调研）{hasEvidence ? '· 已有实测，仅供对照' : ''}
          </button>
          {priorOpen && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-2.5 gap-y-1 px-2.5 pb-2 text-ui leading-relaxed">
              <dt className="text-muted-foreground">擅长</dt><dd className="m-0 text-foreground"><MarkdownContent content={profile.prior.strengths || '—'} inline /></dd>
              <dt className="text-muted-foreground">短板</dt><dd className="m-0 text-muted-foreground"><MarkdownContent content={profile.prior.weaknesses || '—'} inline /></dd>
            </dl>
          )}
        </div>
      )}

      {expanded && (
        <div data-testid={`model-profile-detail-${profile.profileKey}`} className="space-y-3 border-t border-border pt-3">
          {loading && !detail && <p className="flex items-center gap-1.5 text-2xs text-muted-foreground"><Loader2 className="size-3 animate-spin" />正在加载详情…</p>}
          {detailError && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{detailError}</p>}
          {detail && (
            <>
              <section className="space-y-1.5">
                <div className="text-2xs font-medium text-muted-foreground">按岗位类别 × 推理强度切片</div>
                <SliceTable profile={detail} />
              </section>
              <section className="space-y-1.5">
                <div className="flex items-center gap-1 text-2xs font-medium text-muted-foreground"><History className="size-3" />画像版本</div>
                <RevisionList detail={detail} onRolledBack={() => void loadDetail()} />
              </section>
              <section className="space-y-1.5">
                <div className="text-2xs font-medium text-muted-foreground">近期实测（{detail.recentRecords.length}）</div>
                <FieldRecordList records={detail.recentRecords} compact emptyText="暂无实测记录" />
              </section>
            </>
          )}
        </div>
      )}
    </Card>
  );
}
