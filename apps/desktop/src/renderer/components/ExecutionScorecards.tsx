import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  BACKEND_LABEL,
  ROLE_CATEGORY_LABEL,
  type BackendKind,
  type ModelScorecard,
  type ReviewPanelStats,
  type TaskId,
  type TaskMetrics,
} from '@swarmide/shared';
import { Button, Card, EmptyState, FeedbackLine, PageSection } from '@/components/ui';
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

function ModelCard({ model }: { model: ModelScorecard }) {
  return (
    <Card className="gap-3 p-4 shadow-none" data-testid={`scorecard-${model.profileKey}`}>
      <div className="flex flex-wrap items-center gap-2">
        <BackendIcon backend={model.backend} />
        <h3 className="text-ui font-semibold">{formatModelShortName(model.modelId)}</h3>
        <span className="text-xs text-muted-foreground">{BACKEND_LABEL[model.backend]}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs tabular-nums">
          <thead className="text-muted-foreground">
            <tr>
              {['岗位与档位', '执行段', '首审通过', '质量返工', '活跃工时', '实报输出'].map((name) => (
                <th key={name} scope="col" className="px-2 py-1.5 font-medium">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {model.slices.map((slice) => (
              <tr key={`${slice.roleCategory}:${slice.effort}`} className="border-t border-border align-top">
                <th scope="row" className="space-y-1 px-2 py-2 font-normal">
                  <div>
                    {ROLE_CATEGORY_LABEL[slice.roleCategory]} · {formatEffortLabel(slice.effort) || '默认'}
                  </div>
                  <Panels rows={slice.firstReviewByPanel} />
                </th>
                <td className="px-2 py-2">{slice.segments}</td>
                <td className="px-2 py-2">{reviewCount(slice.firstReview)}</td>
                <td className="px-2 py-2">{slice.firstReview.total ? `${slice.qualityReworkRounds} 轮` : '样本不足'}</td>
                <td className="px-2 py-2">
                  {slice.activeWorkMinutes === null ? '未报告' : `${number.format(slice.activeWorkMinutes)} 分钟`}
                </td>
                <td className="px-2 py-2">
                  {usage(slice.output)}
                  {slice.output && (
                    <div className="text-muted-foreground">
                      {slice.output.reportedTurns} / {slice.output.finishedTurns} 回合已报告
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function TaskCard({ metrics }: { metrics: TaskMetrics }) {
  return (
    <Card className="gap-3 p-4 shadow-none">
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
    </Card>
  );
}

export function ExecutionScorecards({ taskId, experienceLink }: { taskId?: TaskId; experienceLink?: React.ReactNode }) {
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
        <PageSection title="本任务记分卡" testId="roles-task-scorecard">
          <FeedbackLine text={taskError?.id === taskId ? taskError.text : null} />
          {task?.id === taskId && <TaskCard metrics={task.metrics} />}
        </PageSection>
      )}
      <PageSection
        title="模型记分卡"
        testId="roles-model-scorecards"
        action={
          <div className="flex items-center gap-2">
            {experienceLink}
            <Button type="button" variant="ghost" size="sm" onClick={() => setRevision((n) => n + 1)}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
          </div>
        }
      >
        <FeedbackLine text={error} />
        {models?.length ? (
          <div className="space-y-3">
            {models.map((model) => (
              <ModelCard key={model.profileKey} model={model} />
            ))}
          </div>
        ) : (
          !error && <EmptyState variant="framed">{models ? '暂无执行样本' : '正在加载执行统计…'}</EmptyState>
        )}
      </PageSection>
    </>
  );
}
