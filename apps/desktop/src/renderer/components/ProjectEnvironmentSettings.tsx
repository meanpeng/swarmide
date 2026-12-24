import { useEffect, useMemo, useState } from 'react';
import type { ProjectEnvironment } from '@swarmide/shared';
import { ChevronDown, Plus } from '@/lib/icons';
import { Button, EmptyState, FeedbackLine, ListGroup, PageSection, Textarea } from '@/components/ui';
import { useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { EnvironmentRunView } from './EnvironmentRunView';
import { useShallowSwarm } from './useShallowSelector';
import { errorMessage } from './shared';

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
const appendLine = (text: string, line: string) => (text.trim() ? `${text.trimEnd()}\n${line}` : line);
const baseName = (dir: string) => dir.split('/').filter(Boolean).pop() ?? dir;

function AddButton({ label, hint, onClick, testId }: { label: string; hint?: string; onClick: () => void; testId: string }) {
  return (
    <Button type="button" variant="outline" size="sm" className="max-w-full" data-testid={testId} onClick={onClick}>
      <Plus className="size-3 shrink-0" />
      <span className="truncate font-mono text-xs">{label}</span>
      {hint && <span className="shrink-0 text-xs text-muted-foreground">{hint}</span>}
    </Button>
  );
}

function ProjectForm({ projectDir }: { projectDir: string }) {
  const { environment } = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [data, setData] = useState<ProjectEnvironment | null>(null);
  const [command, setCommand] = useState('');
  const [files, setFiles] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; ok: boolean } | null>(null);

  const adopt = (next: ProjectEnvironment) => {
    setData(next);
    setCommand(next.config.initCommand);
    setFiles(next.config.files.join('\n'));
  };

  useEffect(() => {
    if (!client) return;
    let alive = true;
    environment.get({ projectDir }).then(
      (next) => {
        if (alive) adopt(next);
      },
      (err) => {
        if (alive) setFeedback({ text: `读取失败：${errorMessage(err)}`, ok: false });
      },
    );
    const off = environment.onUpdated(({ run }) => {
      if (run.taskId === null) setData((cur) => (cur && cur.projectDir === run.projectDir ? { ...cur, trial: run } : cur));
    });
    return () => {
      alive = false;
      off();
    };
  }, [client, environment, projectDir]);

  if (!data) return feedback ? <FeedbackLine text={feedback.text} size="xs" /> : <EmptyState variant="framed">加载中…</EmptyState>;
  if (data.unavailableReason)
    return (
      <EmptyState variant="framed" data-testid="project-env-unavailable">
        {data.unavailableReason}
      </EmptyState>
    );

  const dirty = command.trim() !== data.config.initCommand || lines(files).join('\n') !== data.config.files.join('\n');
  const empty = !command.trim() && lines(files).length === 0;
  const running = data.trial?.status === 'running';
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setFeedback(null);
    try {
      await work();
    } catch (err) {
      setFeedback({ text: errorMessage(err), ok: false });
    } finally {
      setBusy(false);
    }
  };
  const save = async () => adopt(await environment.set({ projectDir, initCommand: command, files: lines(files) }));
  const suggestions = data.suggestions.filter((s) => !command.includes(s.command));
  const candidates = data.fileCandidates.filter((file) => !lines(files).includes(file.replace(/\/$/, '')));

  return (
    <div className="space-y-3">
      <ListGroup>
        <div className="space-y-2 px-4 py-3">
          <label htmlFor="project-env-command" className="text-sm font-medium text-foreground">
            初始化命令
          </label>
          <p className="text-xs text-muted-foreground">
            新建成员工作树后在它的根目录执行，每行一条，出错即停，最长 10 分钟。命令可以联网，但只能写工作树和包管理器缓存，读不到 SSH
            密钥等常见登录凭证。
          </p>
          <Textarea
            id="project-env-command"
            value={command}
            spellCheck={false}
            rows={4}
            data-testid="project-env-command"
            onChange={(e) => setCommand(e.target.value)}
            className="font-mono text-xs"
          />
          {suggestions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">建议</span>
              {suggestions.map((s) => (
                <AddButton
                  key={s.command}
                  label={s.command}
                  hint={s.source}
                  testId={`project-env-suggestion-${s.source}`}
                  onClick={() => setCommand((cur) => appendLine(cur, s.command))}
                />
              ))}
            </div>
          )}
        </div>
        <div className="space-y-2 px-4 py-3">
          <label htmlFor="project-env-files" className="text-sm font-medium text-foreground">
            带入的本地文件
          </label>
          <p className="text-xs text-muted-foreground">
            每行一个项目内的文件或目录，只能是被 Git 忽略的，工作树里已有的不会覆盖，也不会被提交。
          </p>
          <Textarea
            id="project-env-files"
            value={files}
            spellCheck={false}
            rows={3}
            data-testid="project-env-files"
            onChange={(e) => setFiles(e.target.value)}
            className="font-mono text-xs"
          />
          {candidates.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-muted-foreground">找到</span>
              {candidates.map((file) => (
                <AddButton
                  key={file}
                  label={file}
                  testId={`project-env-candidate-${file}`}
                  onClick={() => setFiles((cur) => appendLine(cur, file.replace(/\/$/, '')))}
                />
              ))}
            </div>
          )}
          <p className="text-xs text-warning-subtle-foreground" data-testid="project-env-disclosure">
            这里的文件会复制给这个项目的每个写入成员，成员能读到全部内容，读到的内容可能发给它所用的模型服务。初始化命令运行的安装脚本也能读到。请不要带入生产环境的密钥。
          </p>
          {data.fileIssues.map((issue) => (
            <FeedbackLine key={issue.path} text={issue.reason} size="xs" />
          ))}
        </div>
      </ListGroup>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={busy || !dirty} data-testid="project-env-save" onClick={() => void run(save)}>
          保存
        </Button>
        {running ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="project-env-cancel"
            onClick={() => void run(async () => void (await environment.cancel({ runId: data.trial!.runId })))}
          >
            取消试运行
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || empty}
            data-testid="project-env-trial"
            onClick={() =>
              void run(async () => {
                if (dirty) await save();
                const trial = await environment.trial({ projectDir });
                setData((cur) => (cur && cur.trial?.runId !== trial.runId ? { ...cur, trial } : cur));
              })
            }
          >
            {dirty ? '保存并试运行' : '试运行'}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">试运行使用一个临时工作树，结束后删除。保存后对新成员生效。</span>
      </div>
      {feedback && <FeedbackLine text={feedback.text} ok={feedback.ok} size="xs" testId="project-env-feedback" />}
      {data.trial && (
        <ListGroup className="px-4 py-3">
          <EnvironmentRunView run={data.trial} testId="project-env-trial-run" />
        </ListGroup>
      )}
    </div>
  );
}

/** 「项目环境」：每个项目的成员工作树初始化命令和要带入的本地文件。 */
export function ProjectEnvironmentSettings() {
  const { tasks, activeProjectDir } = useShallowSwarm((s) => ({ tasks: s.tasks, activeProjectDir: s.activeProjectDir }));
  const projects = useMemo(
    () => [...new Set([activeProjectDir, ...tasks.map((t) => t.projectDir)].filter((dir): dir is string => Boolean(dir)))],
    [tasks, activeProjectDir],
  );
  const [picked, setPicked] = useState<string | null>(null);
  const current = picked && projects.includes(picked) ? picked : projects[0];

  return (
    <PageSection
      title="项目环境"
      desc="让成员拿到的新工作树能直接跑起项目。不设置时和现在一样，只复制 node_modules。"
      testId="settings-project-env"
      action={
        projects.length > 0 && (
          <span className="relative shrink-0">
            <select
              value={current}
              data-testid="project-env-select"
              aria-label="选择项目"
              title={current}
              onChange={(e) => setPicked(e.target.value)}
              className="h-8 max-w-[260px] appearance-none truncate rounded-md border border-border bg-background pl-2.5 pr-8 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              {projects.map((dir) => (
                <option key={dir} value={dir} title={dir}>
                  {projects.some((other) => other !== dir && baseName(other) === baseName(dir)) ? dir : baseName(dir)}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden
              className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
          </span>
        )
      }
    >
      {current ? <ProjectForm key={current} projectDir={current} /> : <EmptyState variant="framed">还没有绑定项目目录的任务。</EmptyState>}
    </PageSection>
  );
}
