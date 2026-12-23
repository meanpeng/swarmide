import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  BACKEND_LABEL,
  ROLE_CATEGORY_LABEL,
  type BackendKind,
  type ModelScorecard,
  type ReviewPanelStats,
  type RoleCategory,
  type TaskId,
  type TaskMetrics,
} from '@swarmide/shared';
import { Button, EmptyState, FeedbackLine, PageSection } from '@/components/ui';
import { useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { BackendIcon, formatEffortLabel, formatModelShortName } from '../lib/avatars';
import { errorMessage } from './shared';

const number = new Intl.NumberFormat('zh-CN');
const reviewCount = ({ passed, total }: { passed: number; total: number }) => (total > 0 ? `${passed} / ${total}` : '暂无首审');
const usage = (output: { tokens: number | null; reportedTurns: number; finishedTurns: number } | null) =>
  output?.reportedTurns && output.tokens !== null ? `${number.format(output.tokens)} tokens` : '未报告';

function Panels({ rows }: { rows: ReviewPanelStats[] }) {
  if (!rows.length) return null;
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">按审查组合查看首审</summary>
      <ul className="mt-1 space-y-1">
        {rows.map((row) => (
          <li key={JSON.stringify([row.reviewers, row.missingVerdicts])} className="flex flex-wrap justify-between gap-x-3">
            <span>
              {row.reviewers
                .map((model) =>
                  model
                    ? [BACKEND_LABEL[model.backend], formatModelShortName(model.modelId), formatEffortLabel(model.effort)]
                        .filter(Boolean)
                        .join(' ')
                    : '身份未知',
                )
                .join(' + ')}
              {row.missingVerdicts > 0 && ` · ${row.missingVerdicts} 位未出结论`}
            </span>
            <span className="tabular-nums">{reviewCount(row)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

const ROLE_ORDER = Object.keys(ROLE_CATEGORY_LABEL) as RoleCategory[];
const COLUMNS = ['模型', '执行段', '首审通过', '质量返工', '活跃工时', '实报输出'];

/** Counts first, so a small sample reads as one; the bar only helps the eye compare rows. */
function FirstReview({ passed, total }: { passed: number; total: number }) {
  if (total === 0) return <span className="text-muted-foreground">暂无首审</span>;
  return (
    <div className="flex items-center gap-2.5">
      <span className="w-14 shrink-0">{reviewCount({ passed, total })}</span>
      <span aria-hidden="true" className="h-1 w-16 overflow-hidden rounded-full bg-border">
        <span className="block h-full rounded-full bg-muted-foreground" style={{ width: `${(passed / total) * 100}%` }} />
      </span>
    </div>
  );
}

/** Every model in one table, grouped by the job it did: only the same job makes the numbers comparable. */
function ModelTable({ models }: { models: ModelScorecard[] }) {
  const groups = ROLE_ORDER.map((role) => ({
    role,
    rows: models
      .flatMap((model) => model.slices.filter((s) => s.roleCategory === role).map((slice) => ({ model, slice })))
      .sort((a, b) => b.slice.segments - a.slice.segments),
  })).filter((g) => g.rows.length > 0);
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] text-left text-ui tabular-nums">
        <thead className="text-xs text-muted-foreground">
          <tr>
            {COLUMNS.map((name) => (
              <th key={name} scope="col" className="px-2 py-1.5 font-normal first:pl-0">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        {groups.map(({ role, rows }) => (
          <tbody key={role} data-testid={`scorecard-role-${role}`}>
            <tr>
              <th scope="rowgroup" colSpan={COLUMNS.length} className="pt-5 pb-1.5 font-medium">
                {ROLE_CATEGORY_LABEL[role]}
              </th>
            </tr>
            {rows.map(({ model, slice }) => (
              <tr
                key={`${model.profileKey}:${slice.effort}`}
                data-testid={`scorecard-${model.profileKey}`}
                className="border-t border-border align-top"
              >
                <th scope="row" className="py-2.5 pr-2 font-normal">
                  <div className="flex items-center gap-2" title={BACKEND_LABEL[model.backend]}>
                    <BackendIcon backend={model.backend} />
                    <span>{formatModelShortName(model.modelId)}</span>
                    <span className="text-muted-foreground">{formatEffortLabel(slice.effort) || '默认'}</span>
                  </div>
                  <Panels rows={slice.firstReviewByPanel} />
                </th>
                <td className="px-2 py-2.5">{slice.segments}</td>
                <td className="px-2 py-2.5">
                  <FirstReview {...slice.firstReview} />
                </td>
                <td className="px-2 py-2.5">{slice.firstReview.total ? `${slice.qualityReworkRounds} 轮` : '样本不足'}</td>
                <td className="px-2 py-2.5">
                  {slice.activeWorkMinutes === null ? '未报告' : `${number.format(slice.activeWorkMinutes)} 分钟`}
                </td>
                <td className="px-2 py-2.5">
                  {usage(slice.output)}
                  {/* Partial reporting changes what the total means; complete reporting needs no note. */}
                  {slice.output && slice.output.reportedTurns < slice.output.finishedTurns && (
                    <div className="text-xs text-muted-foreground">
                      {slice.output.reportedTurns} / {slice.output.finishedTurns} 回合已报告
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  );
}

function TaskCard({ metrics }: { metrics: TaskMetrics }) {
  return (
    <div className="space-y-3 rounded-xl bg-muted p-4">
      <dl className="grid grid-cols-2 gap-3 text-xs tabular-nums sm:grid-cols-4">
        {[
          ['首审通过', reviewCount(metrics.firstReview)],
          ['已验收交付', metrics.acceptedDeliveries],
          ['经验召回', metrics.recalledEntries],
          ['MCP 调用', metrics.mcpCalls.total],
        ].map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-ui font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      <Panels rows={metrics.firstReviewByPanel} />
      {Object.entries(metrics.outputByBackend).map(([backend, output]) => (
        <div key={backend} className="flex flex-wrap gap-2 text-xs tabular-nums">
          <span>{BACKEND_LABEL[backend as BackendKind]}</span>
          <span>{usage(output)}</span>
          <span className="text-muted-foreground">
            {output.reportedTurns} / {output.finishedTurns} 回合已报告
          </span>
        </div>
      ))}
    </div>
  );
}

export function ExecutionScorecards({ taskId }: { taskId?: TaskId }) {
  const { scorecards } = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [revision, setRevision] = useState(0);
  const [models, setModels] = useState<ModelScorecard[] | null>(null);
  const [task, setTask] = useState<{ id: TaskId; metrics: TaskMetrics } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<{ id: TaskId; text: string } | null>(null);

  useEffect(() => {
    if (!client) return;
    let current = true;
    setError(null);
    void scorecards.models({}).then(
      (value) => {
        if (current) setModels(value);
      },
      (reason) => {
        if (current) setError(errorMessage(reason));
      },
    );
    return () => {
      current = false;
    };
  }, [client, scorecards, revision]);

  useEffect(() => {
    if (!client || !taskId) return;
    let current = true;
    setTaskError(null);
    void scorecards.task({ taskId }).then(
      (metrics) => {
        if (current) setTask({ id: taskId, metrics });
      },
      (reason) => {
        if (current) setTaskError({ id: taskId, text: errorMessage(reason) });
      },
    );
    return () => {
      current = false;
    };
  }, [client, scorecards, taskId, revision]);

  return (
    <>
      {taskId && (
        <PageSection title="本任务" testId="roles-task-scorecard">
          <FeedbackLine text={taskError?.id === taskId ? taskError.text : null} />
          {task?.id === taskId && <TaskCard metrics={task.metrics} />}
        </PageSection>
      )}
      <PageSection
        title="模型表现"
        testId="roles-model-scorecards"
        action={
          <Button type="button" variant="ghost" size="sm" onClick={() => setRevision((n) => n + 1)}>
            <RefreshCw className="size-3.5" />
            刷新
          </Button>
        }
      >
        <FeedbackLine text={error} />
        {models?.length ? (
          <ModelTable models={models} />
        ) : (
          !error && <EmptyState variant="framed">{models ? '暂无执行样本' : '正在加载执行统计…'}</EmptyState>
        )}
      </PageSection>
    </>
  );
}
