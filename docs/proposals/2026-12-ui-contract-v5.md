# 提案：内核→桌面契约 v5 与对话信息流重构（V1 单流三形态）

- 状态：第 2.5 版（全部阶段完成），已吸收第一轮交叉评审意见
- 日期：2026-12-07
- 影响范围：`packages/shared`、`packages/kernel`、`apps/desktop`、`AGENTS.md`、`docs/ARCHITECTURE.md`
- 版本变化：`CONTRACT_VERSION` 0.3.6 → 0.4.0；`SCHEMA_VERSION` 4 → 5

## 修订记录

| 版本 | 变化 |
|---|---|
| 第 1 版 | 初稿 |
| 第 2 版 | 第一轮评审由两位评审独立对照源码完成，共提出 5 个阻塞点，已逐条核实属实并修正：(1) `delivery_check_prepared` 保留为看板事实，仅在呈现层隐藏；(2) 迁移保留 `field_records.segment_id`，并先冻结 `schema-v4.sql`；(3) `AttentionItem` 改为「统一信封 + 按来源区分的强类型详情」，合入预览保持独立的实时探测；(4) 回合摘要以 `kernelTurnId` 为主键，剥离 `steps` 时同步处理 3 处隐蔽依赖；(5) 改动文件区分「可观测」与「不可比较」，主控在用户目录时禁止全仓 `git diff`。另外采纳：新增实时层、`anchor` 加 `links`、正文禁令从文本检查改为类型层封死、载荷预算按类别分级、阶段依赖调整、迁移范围补全、`legacy` 改名为 `unattributed`、`seat_plan` 移出看板 |
| 第 2.1 版 | 确认 `apiKey` 迁移并在所有输出中打码（第 6 节），从待决事项中移除 |
| 第 2.2 版 | 第 1 阶段实施中的调整：(1) 停用 v2→v3、v3→v4 两条旧迁移链，删除脚本、测试和 `schema-v3.sql`，只保留冻结的 `schema-v4.sql` 作为 v4→v5 的源库定义（理由见第 6 节）；(2) v5 契约先通过 `@swarmide/shared/v5` 子路径导出，内核和前端切换完成后再提升为根导出并删除 v4 定义；(3) 修正 3.1 节无载荷写入点的清单（共 6 处） |
| 第 2.3 版 | 第 2A 阶段实施中的调整：(1) 第 2 阶段拆成 2A「只增不删」、第 4 阶段前端切换、2B「切断旧字段」三步，因为桌面端测试在进程内跑真实内核，必须保证每一步全仓可验证；(2) 系统消息与协作事件的 `anchor`/`links`/`severity` 不再在各写入点手写，而是看板写入时按呈现声明和类型化 id 统一推导（`util/placement.ts`），未声明类型的写入在运行时被拒绝，MCP `board_read` 剥除这些字段；(3) 新增 `delivery_check_failed`、`work_resume`、`review_resume` 三种派活类型；(4) `submit_for_review` 在没有关联派活时也必须给 `title`；(5) 业务类型 `MergePreviewResult`、`StaffingRow`、`ReviewEscalation*`、`CheckpointPhase` 从 `rpc.ts` 移入叶子模块 `decisions.ts`，消除类型层循环依赖 |
| 第 2.4 版 | v5 改为空库启动，取消资产迁移（第 6 节）：经验积累改为按需查阅、相关性召回和自动计分，旧库资产的价值不再值得迁移；旧库仍由内核完整备份。常规任务收尾不再提示整理经验和提报画像。提审前检查改为后台运行，通过后发给审查人，未通过时以 `delivery_preflight_failed` 派活事件退回作者 |
| 第 2.5 版 | 第 4、5 阶段完成后的收尾：(1) 待决的决定卡集中在输入框上方的「待你处理」区，不插在对话流中；处理完成后的回执仍留在流中（R-UI-4 的落地方式）；(2) 成员视角在顶部置顶该成员未完成的派活（任务书：标题、进度、跳转到派活原文），数据来自 `AssignmentView`（R-UI-5）；(3) 载荷上限在看板写入时强制执行：系统、派活、提审、审查结论和待决事项的载荷原样下发，超出 `payloadBudgetFor` 即拒绝写入；成员消息在存储中带步骤，按剥离步骤后的投影计算；(4) 补充「换正文不改分类」测试；(5) v5 契约提升为 `@swarmide/shared` 根导出，删除 `@swarmide/shared/v5` 子路径，以及与 v5 重名的旧版 `AgentMessagePayload`（内核存储形态改为 `StoredTurnMessage`）；(6) 新头像与桌面端字号、颜色、页面组件规范已随第 4 阶段完成，深色主题仍未实现 |

## 1. 背景

当前核心功能可用，但桌面端对话界面与成熟的同类产品（T3 Code、Orca、Codex、Claude Code、Antigravity）相比显得杂乱。经过多轮原型比较，以下界面方向已经确定，不在本次评审范围内：

- 保留现有三栏布局：左侧任务栏、中间对话、右栏放环境与成员。
- 对话信息流采用「单流三形态」（下称 V1），详见第 2 节。
- 成员头像改为纯色几何形加白色胶囊眼，用眼神表达状态；提供浅色和深色两套主题。

做 V1 时发现，界面乱的根源不在样式，而在契约。前端拿到的是一串原始事件，许多显示需要的信息只能从事件里推算，甚至从正文文字里用正则猜。每增加一个需求，就多一处推断或兼容分支。本提案借这次重构把契约一次理顺，让以后的新需求按固定流程接入，不再打补丁。

v5 使用新库，旧库完整备份（第 6 节）。

## 2. 需求

### 2.1 界面需求（V1 单流三形态）

对话流中的每一项只允许是以下三种形态之一：

| 形态 | 视觉 | 承载内容 |
|---|---|---|
| 消息 | 不加框；头像、名字、时间，正文缩进 | 用户消息、主控回复、成员回复（成员视角下） |
| 过程行 | 一行灰字，可展开 | 回合过程（思考、工具、改动、耗时）、团队协作（派活、提审、审查结论）、系统通知 |
| 决定卡 | 流中唯一带框的元素 | 需要用户做决定的事项：命令审批、成员提问、招聘、编队变更、审查升级、合入、额度受阻、画像更新、实测评价 |

- R-UI-1：每个回合只有一行过程行，例如「2 分 28 秒 · 6 个工具 · 召回 3 条经验 · 改 52 文件 +4341 −988」。展开后才显示思考、工具、改动文件、回退和分叉。改动文件算不准时显示「改动未知」，不显示 0。
- R-UI-2：团队协作按派活聚合成一行，例如「界面核心 → 界面审查 · P0-D2 第 2 轮通过 · 累计 4 条阻断」。展开后是这次派活的时间线。
- R-UI-3：系统通知归到它的主归属（回合、派活、待决事项或任务），只在对应的过程行里体现为计数或摘要。不属于任何回合或派活的，只进看板的事件日志。错误和警告级别的通知例外，在流中显示为高亮的过程行。
- R-UI-4：「需要你」只有一个列表，统一卡头：图标、标题、一句说明、发起人、操作按钮。各类卡片的正文和操作保留自身的业务字段。处理完后缩成一行回执留在流中。侧栏待办数从同一个列表计算。
- R-UI-5：成员视角顶部置顶这位成员当前的任务书，输入框上方显示成员清单；别人发给这位成员的事件按过程行显示。
- R-UI-6：输入框上方最多一条常驻条：有计划时显示计划，没有计划时显示运行中的成员。

### 2.2 工程需求

- R-ENG-1：前端的分组、路由、重要性判断和归属判断不依赖事件正文；正文只用于展示。
- R-ENG-2：每一种事件或载荷类型，在契约层必须声明呈现形态和主归属；新增类型如果没有声明，编译直接失败。
- R-ENG-3：同一份状态只有一个权威投影，快照里不出现由另一份投影推导出来的副本。
- R-ENG-4：列表接口只返回摘要。工具步骤和原始长日志禁止出现在 `board/page` 中，各类载荷按类别设置体积上限。
- R-ENG-5：运行时代码和共享类型都不保留旧版兼容；破坏性变更提升版本号；v5 采用空库启动。
- R-ENG-6：新增一类信息有固定的接入清单，并有机械检查保证。

### 2.3 不做的事

- 不改三栏布局，也不改设置、人才库、看板、Diff 等页面的信息结构（另行跟进）。
- 不改成员间 MCP 协作的语义，只调整载荷的类型化程度和看板中的噪音。
- 本提案不实现深色主题和新头像；它们只依赖前端样式，可以并行做。

## 3. 现状

以下数据来自 2026-12-07 本机 `kernel.sqlite` 的只读查询，代码位置以当时的 `main` 为准。

### 3.1 契约结构

- **看板事件**：`BoardEvent.payload` 的类型是 `unknown`（`packages/shared/src/domain.ts:194`）。共有 8 种事件（`domain.ts:96-98`），其中 `approval` 已经没有生产者，属于死类型。
- **系统消息**：内核写入看板的系统消息约有 27 种带 `type` 的载荷，契约层没有对应的联合类型。另有 6 处写入完全没有载荷，只有正文：
  - `orchestrator/turn-runner.ts:260`：成员私自 git commit 的警告
  - `orchestrator/session-pool.ts:262`：请求压缩上下文
  - `orchestrator/gates.ts:70`：主控完全放行后的交接通知
  - `orchestrator/gates.ts:117`：等待额度后重试失败
  - `orchestrator/workspace-roster-sync.ts:197`：成员被解雇并移出工作区名单
  - `orchestrator/workspace-roster-sync.ts:309`：工作区成员被修订

  全量清单与 v5 中的对应类型见 `packages/shared/src/board/system.ts`。
- **快照**：`TaskSnapshot`（`packages/shared/src/rpc.ts:40`）里待决事项有三份投影：`pendingDecisionGates`（`rpc.ts:50`）、`pendingTalentGates`（`:52`）、`pendingGateViews`（`:54`）。注释写明 `pendingGateViews` 才是权威投影，前端在 `apps/desktop/src/renderer/store/taskState.ts:126-144` 由它重新推出另外两份。命令审批单独放在 `pendingApprovals`，推送也是另外两条（`approval/updated`、`gate/updated`）。合入预览（`merge_preview`）是一种待决事项类型，但它不进收件箱（`packages/kernel/src/db/gate-repo.ts:61`），本质上是实时探测的结果。
- **实时通道**：
  - `turn/item`（`rpc.ts:502`）承载正文、思考、工具条目，条目 id 由内核生成，格式为 `${kernelTurnId}:${seq}`（`domain.ts:103`）。
  - `engine/event`（`rpc.ts:503`）在内核侧已经过滤掉条目类事件（`packages/kernel/src/orchestrator/norm-ingest.ts:64`），但前端 `applyNormEvent` 仍保留了处理 `text_delta`、`tool_call` 的旧分支（`store/streamState.ts:330`、`:336`）。
- **回合标识**：看板事件的 `turn_id` 存的是引擎原生的回合 id。它在回合开始前、启动失败或崩溃时可能为 null；`kernelTurnId` 只出现在实时快照里（`domain.ts:138`），看板事件中没有落库。
- **文件体量**：体量上限为每个文件 600 行（`scripts/size-baseline.json`）。`rpc.ts` 已有 571 行，`domain.ts` 391 行，`payloads.ts` 377 行。

### 3.2 真实数据画像（280 条看板事件）

- **成员消息**：123 条，其中 29 条正文为空，只是存工具步骤的分段；同一个回合最多拆成 6 条消息。
- **载荷体积**：成员消息的载荷平均 29 KB，最大一条 870 KB、293 个步骤，`board/page` 会把这些全部返回。另有评审实测，合法的 8 项校验摘要提审载荷可达 48,424 字节；多成员编队提案和实测批次在 10–20 KB。
- **回合耗时**：带 `turnEnd.durationMs` 的只有 64 条。
- **系统消息**：89 条，分 10 种类型。其中：
  - `delivery_check_prepared` 11 条，对用户没有显示价值，但它是提审流程的锚点，见 3.4。
  - 召回经验、记录经验共 60 条，已经带上 `turnId`。
  - `seat_plan` 正文为空，它实际承担的是成员计划的持久化（`db/board-queue-repo.ts:105` 的 `latestSeatPlanEvents`）。
- **协作事件**：派活 8 条、提审 11 条、审查结论 13 条。派活载荷里没有标题字段。
- **实测评价**：88 条，归因质量 `clean` 56 条、`legacy` 32 条、`mixed_switch` 2 条。

### 3.3 前端从正文推断的位置

| 位置 | 推断内容 |
|---|---|
| `components/timeline/mainline.ts:22` | 用正则 `/额度受阻\|停滞\|失败\|冲突\|增援请求/` 判断系统消息是否重要 |
| `mainline.ts:330` | 载荷里没有轮次时，从正文里匹配「第 N 轮」 |
| `mainline.ts:352` | 派活标题取自正文首行，去掉前缀后截断 |
| `mainline.ts:357` | 收件人为空时，从正文里解析「[派活 -> @X]」 |
| `mainline.ts:377` | 协作事件归组靠启发式遍历（`walkCollabRun`） |
| `components/cards/AskUserCard.tsx:86` | 从正文里匹配 `@名字` 来确定提问的成员 |
| `components/timeline/TurnChangeSummary.tsx:17` | 回合改动文件从各后端的工具入参中解析（`extractEditDiff`），通过 shell 改的文件会漏 |

正文在前端也有正当用途，例如 Markdown 渲染、长消息折叠时的行数计算、导出时的代码围栏、用户气泡里的高亮。因此约束对象应是「分类与路由逻辑」，而不是对正文的所有字符串操作。

### 3.4 内核侧的约束与问题

- **`delivery_check_prepared` 是提审流程的锚点**：MCP `prepare_delivery_check` 返回它的看板序号 `preparedSeq`（`orchestrator/assignment-flow.ts:182-191`）。`submit_for_review` 依赖这个序号做轮次校验，并拒绝旧请求（`assignment-flow.ts:228-234`）；序号还会写入提审的引用（`:326`）。它不能移出看板。另外 `seat_checks` 是审查关系表，记录谁审谁（`db/schema.sql:95`），不适合存放这类记录。
- **检查点的可观测范围**：独立工作树的检查点只用 `git add --update` 采集已跟踪的文件（`worktree/checkpoints.ts:54`、`:133`），回合内新建的未跟踪文件不可见；主控在用户目录工作时只记录 HEAD（`orchestrator/checkpoints.ts:171-176`）。因此「检查点前后差异」并不等于这个回合的全部改动，而在用户目录跑全仓 `git diff`，又会把用户自己的未提交改动算到主控头上。
- **成员提问的兼容字段**：载荷中保留了旧单题格式的 `question`、`options`、`multiSelect`（`packages/shared/src/payloads.ts:143`）。
- **成员读看板**：MCP `board_read` 支持 `includeSteps`（`orchestrator/board-tools.ts:70-82`），并且已有噪音过滤（`orchestrator/mcp-compact.ts:10`）和跨成员的脱敏。

### 3.5 已有规范与迁移机制

- `AGENTS.md` 是仓库规范的唯一来源，已有：
  - 新增 RPC 的检查清单（第 53 行）
  - 新增待决卡片的检查清单（第 64 行）
  - 「运行时不保留旧版兼容」的红线（第 75 行起）
  - 离线迁移脚本的约定
- 目前没有任何规定约束「前端如何消费事件」。
- **启动时的版本处理**：检测到旧库会完整备份到 `backups/`，并重建空库（`docs/ARCHITECTURE.md:35`）。
- **迁移脚本**：现有两个，`v2-to-v3.mjs` 使用冻结的 `schema-v3.sql`；`v3-to-v4.mjs` 直接读取当前的 `packages/kernel/src/db/schema.sql`（第 10 行、第 294 行）。
- **v3→v4 的字段处理**：`v3-to-v4.mjs` 迁移实测评价时只清空 `task_id` 和 `batch_seq`，**保留** `segment_id`（第 232-233 行）。它还清空 `workspace_experiences.source_task_id`（第 177 行）和 `model_profile_revisions` 的 `task_id`、`proposal_seq`（第 236 行）。
- **`segment_id` 的作用**：画像统计按它把同一段工作的主控评价和用户评价去重（`talent/profiles.ts:55`）。

## 4. 方案

### 4.1 契约分四层

| 层 | 内容 | 消费方 | 约束 |
|---|---|---|---|
| 事实 | 看板事件：只追加不修改，载荷按 `kind` 加 `type` 做成带标签的联合类型 | 成员间通信（MCP）、审计、前端显示正文 | 只记录有协作或审计意义的事实；纯显示用途的状态不写看板 |
| 投影 | 内核计算的权威读模型：任务视图、回合摘要、派活时间线、「需要你」列表、计划、统计。先给一份快照，之后增量推送，每次推送带事件序号 | 前端读状态 | 前端不从事件重算投影已提供的数据；同一份状态只有一个投影；前端按事件序号丢弃过期推送 |
| 实时 | 运行中回合的条目流（`turn/item`）、流式气泡、未落库的草稿、合入预览的实时探测 | 前端运行中视图 | 与落库数据共用 `itemId`；回合结束到回合摘要落库之间，前端沿用实时数据，不闪烁、不回退 |
| 呈现声明 | 每种载荷类型声明：形态（消息、过程行、决定卡、不显示）、主归属、默认级别 | 前端注册表 | 声明是 `packages/shared` 中的纯数据；前端注册表用穷尽映射，缺项即编译失败 |

### 4.2 共享包按子目录重组

```
packages/shared/src/
  board/       events.ts（BoardEvent 联合）、system.ts（SystemPayload）、collab.ts、gates.ts
  views/       task.ts、turn.ts（TurnSummary）、assignment.ts、attention.ts、plan.ts
  presentation.ts   呈现声明表
  rpc/         commands.ts、events.ts（推送）
```

按子目录拆分，保证每个文件不超过 600 行。`domain.ts`、`payloads.ts`、`rpc.ts` 中的对应内容迁入后删除或缩减。

### 4.3 关键类型（草案）

```ts
// 呈现声明
type Form = 'message' | 'process' | 'decision' | 'hidden';
type Anchor = { turn: KernelTurnId } | { assignment: AssignmentId } | { gate: BoardSeq } | { task: true };
type Links = { turn?: KernelTurnId; assignment?: AssignmentId; gate?: BoardSeq; seat?: SeatId; refs?: BoardSeq[] };
type Severity = 'info' | 'warn' | 'error';

// 系统消息：主归属唯一（决定显示位置，防止重复渲染），关联键可多个（用于跨视图跳转）
type SystemPayload =
  | { type: 'experience_recalled'; anchor: { turn: KernelTurnId }; links: Links; severity: 'info'; seatId: SeatId; entryIds: ExperienceId[] }
  | { type: 'foreign_commit'; anchor: { turn: KernelTurnId } | { task: true }; links: Links; severity: 'warn'; seatId: SeatId; from: string; to: string }
  | { type: 'delivery_check_prepared'; anchor: { assignment: AssignmentId }; links: Links; severity: 'info'; round: number; deliverySha: string /* … */ }
  | { type: 'review_arbitration'; anchor: { assignment: AssignmentId }; links: Links; severity: 'info'; /* … */ }
  | /* ……其余类型逐一列出 */;
// foreign_commit 是异步检测出来的，检测时对应回合可能已经结束，主归属允许退回到任务

// 回合摘要：新表 turn_summaries，以 kernelTurnId 为主键
interface TurnSummary {
  kernelTurnId: KernelTurnId; nativeTurnId: TurnId | null; seatId: SeatId;
  startedAt: EpochMs; endedAt: EpochMs | null; durationMs: number | null; stopReason: StopReason | null;
  thoughtMs: number; tools: Record<ToolKind, number>; failedTools: number;
  files:
    | { status: 'observed'; items: { path: string; additions: number; deletions: number; untracked?: boolean }[] }
    | { status: 'unavailable'; reason: 'no_checkpoint' | 'user_workdir' | 'non_git' | 'timeout' };
  recalledExperienceIds: ExperienceId[]; recordedExperienceIds: ExperienceId[];
  autoApprovals: number; triggerSeqs: BoardSeq[]; answerSeq: BoardSeq | null;
}

// 派活：Assignment 增加必填 title；派活时间线投影
interface AssignmentView {
  id: AssignmentId; title: string; authorSeatId: SeatId; checkerSeatIds: SeatId[]; state: AssignmentState;
  rounds: { round: number; preparedSeq: BoardSeq | null; deliverySha: string | null;
            verdict: 'approve' | 'changes_requested' | null; blockers: number; at: EpochMs }[];
}

// 需要你：统一信封 + 按来源区分的强类型详情
type AttentionItem = AttentionEnvelope & (
  | { source: 'approval'; detail: ApprovalRequest }          // 保留 hardGate / sandboxEscape / networkEgress / sessionPattern 等安全标记
  | { source: 'gate'; kind: GateKind; detail: GateDetail }     // 保留多题提问、可编辑招聘提案、编队变更 diff、expectedDrafts、baseRev 等
);
interface AttentionEnvelope {
  id: string; taskId: TaskId; lane: GateLane; owner: 'user' | 'lead';
  status: GateViewStatus | ApprovalState;   // 审批包含 denied / expired
  title: string; summary: string; actor: SeatId | 'kernel'; createdAt: EpochMs; updatedAt: EpochMs;
  countsAsTodo: boolean;                     // 统一的待办计数口径
  receipt?: { summary: string; seq?: BoardSeq };   // 审批不一定有看板序号
}
// 合入预览不进 AttentionItem，继续用 merge/preview、merge/check 的实时探测接口
```

### 4.4 接口调整

| 接口 | 调整 |
|---|---|
| `board/page` | 成员消息不再携带 `steps`，改带 `kernelTurnId` 和 `hasSteps`；原始长日志一律改走详情接口 |
| 新增 `turn/steps` | 按 `kernelTurnId` 取步骤明细，在展开过程行、打开工具检查器、回退预览时调用 |
| 新增 `turn/summaries` | 按一批 `kernelTurnId` 或按看板序号区间批量取回合摘要，用于往前翻页的历史 |
| 新增推送 `turn/summary` | 回合摘要的增量推送 |
| 新增推送 `assignment/updated` | 派活时间线的增量推送 |
| 新增推送 `attention/updated` | 「需要你」列表的增量推送；取代 `gate/updated` 的列表用途。`approval/updated` 只保留给审批明细，各决策接口（`approval/respond`、`staffing/decide` 等）不变 |
| `TaskSnapshot` | 删除 `pendingDecisionGates`、`pendingTalentGates`、`pendingGateViews`、`pendingApprovals`，改为 `attention: AttentionItem[]`；新增最近 N 个 `turnSummaries` 和 `assignments: AssignmentView[]` |
| `TaskSummary` | 待办数改用 `countsAsTodo` 的口径计算 |
| `engine/event` | 契约中注明只承载非条目类事件；前端删除处理正文和工具的旧分支 |

### 4.5 内核调整

1. **回合标识**：看板事件新增 `kernel_turn_id` 列，成员消息、经验类事件和回合相关的系统消息都写入它；原生 `turn_id` 只作为附加信息保留。
2. **回合摘要**：回合结束时写入 `turn_summaries`。分段冲刷与运行中的工具可能交错，统计以回合内的全部条目为准，不按最大 `itemId` 截断。改动文件按以下规则计算：
   - 独立工作树：检查点前后差异，再叠加经过过滤的未跟踪文件增量；过滤规则沿用检查点的凭证路径排除，并设耗时上限。
   - 主控在用户目录：不跑全仓 `git diff`，`files` 记为 `unavailable`，原因 `user_workdir`。
   - 非 Git 任务、超时或无检查点：`unavailable`，并写明原因。
3. **系统消息**：每一处写入看板的系统消息都改用 `SystemPayload` 构造器，由类型系统保证带 `anchor`、`links`、`severity`；补齐 3.1 节列出的无载荷写入点（`foreign_commit` 等），并完成全量盘点。
4. **`delivery_check_prepared`**：保留在看板中，呈现声明标为 `hidden`，提审的 MCP 契约不变。
5. **`seat_plan` 移出看板**：新增 `seat_plans` 表，存每位成员的当前计划和首次出现时间；`seatPlans` 快照和 `seatPlan/updated` 推送改从这张表读取；看板不再写 `seat_plan` 事件，同时删除 `latestSeatPlanEvents`，以及前端 `mainline.ts:291` 的过滤分支。
6. **派活标题**：MCP `assign` 增加必填 `title`（不超过 60 字），写入 `assignments.title`；派活、提审、审查结论的载荷带上 `assignmentId` 和类型标记。
7. **「需要你」投影**：由 `projection-publisher` 产出，合并命令审批和各类待决事项，计算统一的待办口径。
8. **MCP `board_read`**：`includeSteps=true` 时从回合步骤存储中回填，维持现有的噪音过滤和跨成员 `experience_*` 脱敏；跑 `prompt-tool-budget.test.ts` 和回包精简相关测试，体积只降不升。

### 4.6 前端调整

1. **呈现注册表**：新增 `timeline/presentation.tsx`，用 `satisfies Record<PayloadType, Renderer>` 做穷尽映射；过程行、决定卡、消息各只有一个基础组件。
2. **过程行的数据来源**：改读 `TurnSummary` 和 `AssignmentView`。删除 `TurnChangeSummary` 解析工具入参的逻辑，以及 `mainline.ts` 中的推断函数；`files.status` 为 `unavailable` 时显示「改动未知」。
3. **剥离 `steps` 后需同步修改的 3 处**：
   - `isEmptyAgentMessage`（`TimelineView.tsx:116`、`:198`）不能再按 `steps` 判断，否则只调了工具、没写正文的回合会被整段过滤掉，改为按 `hasSteps` 或回合摘要判断。
   - 流式冲刷后的去重（`store/streamState.ts:103-112`）改为只用 `flushedItemIds`，不再读 `payload.steps`。
   - 工具检查器和回退预览改走 `turn/steps`。
4. **「需要你」**：「需要你」区和侧栏待办数改读 `attention`，各决定卡的正文和操作读对应来源的 `detail`；合入预览卡保持实时探测。
5. **清理**：删除 `taskState.ts` 推导旧版待决事项的逻辑，以及 `streamState.ts` 处理 `engine/event` 正文和工具的旧分支。
6. **按 V1 规则重写**：`TurnBlock`、`TimelineTurnRow`、`CollabRunBar`，以及各决定卡的卡头（基于 `cardPrimitives.tsx`）。
7. **衔接**：回合结束后、回合摘要到达前，过程行沿用实时数据计算的临时值；推送和快照按事件序号丢旧。

### 4.7 写进 AGENTS.md 的准则

新增「UI 契约」一节，每条准则对应一项机械检查：

| 准则 | 机械检查 |
|---|---|
| 分类与路由不依赖正文 | 类型层封死：前端的分组、路由、重要性和归属判断函数，签名只接收 `Omit<BoardEvent, 'body'>` 或专门的视图类型；补一组「换正文不改分类」的测试。不对正文的普通字符串操作做文本禁令 |
| 每种载荷必须声明呈现形态和主归属 | `presentation.ts` 与前端注册表都用 `satisfies Record<…>`，漏项即编译失败 |
| 同一份状态只有一个投影 | 架构测试：`TaskSnapshot` 字段白名单 |
| 列表只给摘要，明细按需获取 | 测试：`board/page` 返回的成员消息不含 `steps`；载荷按类别设上限：通知和消息 8 KiB，结构化决定卡和提审 64 KiB，超出的内容走详情接口（阈值按实测数据最终确定） |
| 实时条目与落库条目共用 `itemId`，投影带事件序号 | 现有测试延续，补充冲刷交错的用例 |
| 共享类型不保留旧版字段 | 架构测试：`packages/shared` 中禁止出现旧版标记字段，确有例外需进白名单 |

同时把现有检查清单第 1 条（新增 RPC）和第 3 条（新增待决卡片）合并为「新增一类信息」：

1. 在 `board/` 中加入带类型的载荷；
2. 在 `presentation.ts` 中写呈现声明（形态、主归属、关联键、级别）；
3. 内核产生事件，并更新相关投影；
4. 前端注册表补上对应项（编译器会强制）；
5. 补测试：内核产生事件、投影正确、前端渲染、换正文不改分类。

## 5. 实施计划

所有阶段在同一条集成分支上完成，中间不发布半成品版本。

| 阶段 | 内容 | 依赖 | 并行 |
|---|---|---|---|
| 1 | 写 `AGENTS.md` 准则；`packages/shared` 按子目录重组并写出类型骨架；把当前 `schema.sql` 冻结为 `scripts/migrate/schema-v4.sql`，停用旧迁移链；写出 v5 `schema.sql`；准备前端用的样例数据 | 无 | — |
| 2 | 内核：4.5 节全部内容 | 1 | 与 4 并行 |
| 4 | 前端：4.6 节全部内容，先基于样例数据开发，再接真实内核 | 1（联调依赖 2） | 与 2 并行；头像和深色主题随时可并行 |
| 5 | `npm run verify` 全绿；用临时库验证备份与空库启动；更新 `docs/ARCHITECTURE.md` 中关于 v4 的描述 | 2、4 | — |

## 6. v5 空库启动

v5 使用新库，旧库由内核完整备份。工作区经验、画像、实测、成员名册、全局设置和任务历史均从新库开始。冻结的 v4 DDL 留作历史结构参考。

验证使用临时数据库，检查旧版 WAL 内容随备份保留、新库各表为空，以及无实测时的选型摘要。

## 7. 风险

| 风险 | 应对 |
|---|---|
| 改动横跨三层，现有测试会大面积失效 | 阶段 1 先定类型和样例数据；后续阶段按类型改测试，不为了通过测试而保留旧字段 |
| 「需要你」合并后，审批和待决事项的并发语义可能变化 | 各决策接口和乐观锁字段原样保留，只统一列表信封与计数；并发冲突测试原样迁移 |
| 未跟踪文件统计耗时过长或误采敏感文件 | 沿用检查点的凭证路径排除规则，设耗时上限，超时记为 `unavailable` |
| 成员通过 `board_read` 读到的内容变化，影响提示词预算 | 提示词预算和回包精简测试只降不升 |
| 剥离 `steps` 后的隐蔽回归 | 4.6 节第 3 条列出的 3 处列入验收项，并各补一条回归测试 |

## 8. 待决事项（已结）

| 事项 | 结论 |
|---|---|
| 载荷上限的最终阈值 | 已定：消息、过程行和隐藏事件 8 KiB；决定卡及带证据的过程行（检查失败、提审、复跑结果、集成检查结果）64 KiB。看板写入时强制执行，现有内核测试中的全部写入都在上限内 |
| `foreign_commit` 主归属退回到任务时，是否同时在对应回合显示 | 已定：只按主归属显示，回合一侧通过 `links` 提供跳转 |
