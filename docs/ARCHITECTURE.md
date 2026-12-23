# SwarmIDE 架构

SwarmIDE 面向 macOS 本地多模型协作，单任务单仓库。用户可在任务中招聘不同后端成员、审查确切提交、确认合入并在 Diff 视图触发推送或 PR。远程宿主机、云同步、定时自动化、插件市场、网页预览、API Key 自建 Agent 循环及无人值守自动强推仍在范围外。

日常命令、模块红线与变更清单见根目录 [AGENTS.md](../AGENTS.md)。

## 进程、分层与依赖方向

```mermaid
flowchart LR
  M[Electron 主进程] -->|启动和连接| K[Node 内核]
  R[React 渲染进程] <-->|MessagePort RPC| K
  K <-->|stdio| C[Claude / Codex / Antigravity]
  C -->|stdio MCP shim| K
  K --> D[(SQLite WAL)]
  K --> W[Git 工作树]
```

三层工作区单向依赖。依赖与分层的规范条文及对应守卫测试以 [AGENTS.md「Architecture & Dependency Direction」](../AGENTS.md#architecture--dependency-direction) 为准，本节只说明各层职责：

- **`packages/shared`**：纯契约层（领域类型、`RpcCommands`/`RpcEvents`、契约 v5 看板载荷 / 视图投影 / 呈现声明、执行记分卡与经验契约、归一化事件）。破坏性变更提升 `CONTRACT_VERSION`。
  - Codex 协议类型：`packages/shared/src/codex-protocol.ts` 是运行时手写维护的精简子集；`npm run gen:codex` 用于从本机 `codex` CLI 生成临时完整快照以比对协议漂移，不直接写入运行时源码目录。
- **`packages/kernel`**：无头 Node 内核（运行于 Electron `utilityProcess` 或 `stdio`），是 SQLite 的唯一写者，界面重载与模型回合独立。
  - 传输层：Zod v4 声明式 MCP 工具注册表（`mcp/registry.ts` + `schema-normalize.ts` + `schemas/*`）与分领域同步校验 RPC 分发器（`rpc/dispatcher.ts` + `schemas/*` + `handlers/*`）。MCP 处理函数的参数类型由各工具的 Zod schema 推导（`McpArgs<N>`）。
  - 状态写入：派工单、投递与席位运行态各有一张转换表（`util/{assignment,delivery,seat-runtime}-transitions.ts`），由对应 repo 的唯一写入口校验，非法转换抛错且不写库。事务内登记的推送与副作用（`ctx.emit`、`store.afterCommit`、编排层领域事件）在最外层提交后执行，回滚即丢弃。
  - 读模型集中在 `orchestrator/projections/`。仓库通过 `StoreChange` 在提交后报告变更，发布器合并同一轮的实体 ID，与快照共用派工、待办和会话提示的计算逻辑。派工按变更 ID 查询，会话提示通过 `sessionHint/updated` 下发。后台待办按任务集合查询，归档后释放可重建的投影缓存。
- **`apps/desktop`**：薄主进程（生命周期与窗口）+ React 渲染进程（`MessagePort` 客户端、切片化 `SwarmStore` + `useSwarmControllers()` 控制器与 `TimelineView` 按 `PresentationKey` 穷尽注册表渲染 + 阈值自适应虚拟化）。

  - 控制器和动作负责发命令，Store 切片按实体合并推送。队列、席位计划和活跃回合由各自切片持有，活动快照不再保留副本。断线时清空连接相关状态，保留本地草稿和偏好。启动时仅为当前任务拉取快照并缓冲该任务的并发事件，其他有待办的任务通过 `attention/batch` 分批读取待办和通知所需信息。失败时拆分重试，两组都失败即停止，保留已知待办并提示用户。普通操作依靠推送同步，切换、重连、手动刷新和事件缺失时重新读取。组件只订阅所需字段，提及候选由共享函数从席位推导。

## 存储、Schema v9 与单向镜像

- **Schema v9 单一事实源**：`packages/kernel/src/db/schema.sql` 定义全部正式表、列、约束与索引（`meta.schema_version = '9'`，`seats` 与 `members` 显式持久化 `role_category`）。核心运行路径不保留启动期兼容逻辑（见 AGENTS.md Hard Red Lines）。
  - **稳定工作区成员身份（`members` 表）**：任务内 `seats.member_id` 外键指向稳定 `members.id`（主控与临时成员为 `NULL`），成员私有经验 `workspace_experiences` 按 `member_id` 建键，彻底消除跨任务同代判定与改名经验搬运。
  - **独立门禁投影表（`gates` 表）与不可变看板日志**：门禁状态统一写入 `gates` 表由 `GateRepo` 管理，`board_events` 挂有 `trg_board_events_immutable` 触发器机械禁止 `UPDATE`，回归纯追加审计日志；`ProjectionPublisher` 在微任务中合批下发任务摘要（`taskSummary/updated`）、待办（`attention/updated`）、空闲成员（`idleRoster/updated`）及按派活 ID 上推的 `assignment/updated`。任务快照附带 `asOfEventSeq`，桌面按实体合并后到的更新。
  - **看板分页**。一次查询读取看板行、收件人、门禁和注解。桌面分页仅复用上一页不可变的回合摘要，首次读取仍从历史步骤生成摘要，事务内的读取不写入缓存。MCP 与详情接口继续读取原始记录。
  - **统一 Turn / Item 生命周期**：`TurnStream` 为回合内 `thought` / `text` / `tool` 分配确定性 `itemId`，通过 `turn/item`（`started → delta → completed`）与 `flushedItemIds` 同步与去重。回合消息和用户插话共用看板事件的 `kernelTurnId`。`board/page` 与看板推送共用摘要投影，展开历史过程时由 `turn/steps` 按回合读取原始条目及所属看板序号。回退预览通过 `checkpoint/get` 读取影响范围。
- **v8 → v9 离线迁移**。关闭使用源库的应用后，可用 `node scripts/migrate/plan-c-v8-to-v9.mjs SOURCE.sqlite TARGET.sqlite` 生成新副本。脚本保留任务、历史、成员、经验及权限设置，转换派工状态和检查约定，关闭旧编制卡与主控侧旧审查卡，校验外键和数据库完整性。迁移不复制或重写 Git 工作树。应用直接打开旧库时仍走既有的完整备份与空库启动路径。更高版本数据库会被拒绝并保留原文件。
- **SQLite 唯一事实源与单向导出**：工作区经验 Markdown 镜像由 DB 单向导出，读取 RPC 不回填（规则见 AGENTS.md Hard Red Lines）。

- **经验与模型观测**：常驻提示只提供查阅方式，现有回合投递按相关性附上最多三则短摘录。主动查阅计数和自动召回事实独立记录，均只描述使用情况。模型执行统计按档位与岗位（`seat_model_segments` 持久化各分段 `role_category`，并区分未上报与零 token），从模型段、审查与回合事实投影至 `check_resources` 和成员页的模型记分卡。首审按实际投票模型和档位的组合统计，缺席和身份未知单列；返修与环境失败分别计量。Agent 提交的目录经验记录来源任务、成员和模型，经维护者批准后才可召回或导出。任务用 `task/metrics` 按需读取首审、已验收交付、各后端原始输出及报告覆盖、知识工具调用次数；计数只采集通过授权与参数校验的调用。

- **提审检查**：`set_task_contract.deliveryChecks` 配置同一组根 npm 检查，用于提审候选、集成结果和用户合入预览。`submit_for_review` 提交候选后进入 `verifying` 并返回，内核在后台通过隔离运行器验证候选 SHA，任务归档或内核关闭时取消。确认的检查失败以 `delivery_preflight_failed` 留痕。自上次送审以来，第一次失败退回作者，累计达到两次时交给主控仲裁；检查期间候选、派活或检查约定有变化时，本次结果作废并同样退回。基线缺少检查脚本、候选改写了检查入口、检查超时或环境不可用时，提审记录带上对应状态。

- **派活和提审定位**：派活携带岗位路径样本及可见的工作树起点。提审沿用交付 Diff 的基线，记录候选提交的路径样本和验证证据，供投递、`board_read` 与经验召回复用。文件内容和完整 Diff 按需读取。

## 核心不变量与运行期故障恢复

- **任务内成员强隔离**：所有任务内成员引用均采用复合外键 `(task_id, seat_id)`，投递与提及表通过触发器强制仅允许指向当前任务中 `lifecycle = 'active'` 的成员。
- **运行期故障恢复**：崩溃投递恢复（`unknown_outcome`）、合并意图启动对账、`ask_user` 超时与自动采纳、未清理工作树重试队列（`pending_worktree_cleanups`）、镜像脏代重试（`dirty_gen > synced_gen`）以及 Antigravity 私有 home `.migrated` 权限保护。清理历史兼容时不得删除，清单以 AGENTS.md Hard Red Lines 为准。

## 引擎边界

- 三个后端的只读都由 CLI 自身强制：Claude 用工具白名单（并默认通过 `--disallowedTools AskUserQuestion` 屏蔽原生提问工具，避免与 swarm MCP `ask_user` 冲突；成员侧另带子代理护栏），Codex 用进程沙箱，Antigravity 用私有 home 里的拒绝规则（禁命令、写文件、联网）。命令被禁后只读 Antigravity 无法列目录，内核为这类席位（含只读主控）额外开放 swarm MCP `list_files`，沿用同一份拒读名单；其他席位看不到也调不动它。宿主审批是第二道防线。即使从基线识别出验证命令，沙箱关闭时仍可能运行成员改过的测试。
- Antigravity 跑在应用私有的 home（`--gemini-dir`，按权限档分进程），不继承用户 `~/.gemini` 的全局放行；规则写在 `config/config.json` 的 `globalPermissionGrants`，ACP 下 `settings.json` 的 `permissions` 不生效。各 home 的会话目录链接到同一个共享存储，成员换权限档后仍能原生恢复。自动编辑的沙箱兜底用终端沙箱加 `proceed-in-sandbox`，沙箱外重试回到宿主审批，不走 agy 的 auto 审核。登录走系统钥匙串，与本机 agy 共用。原生恢复失败或缺少压缩能力时，可用近期看板进展接力。
- Codex 中断可能留下工具进程。无法唯一确认残留进程时冻结对应工作树的写锁。成员会话裁剪插件与 MCP 时保留 swarm MCP 和网关配置。应用使用私有 Codex home：`config.toml` 每次启动 Codex 时跟随本机配置（指向缺失文件的模型目录行会去掉），文件凭证 `auth.json` 链接到本机那份，换账号后应用随之切换。
- 主控权限只作用于自己的会话。可写成员使用原生沙箱中的 `auto_edit`，只读成员使用 `read_only`。可写成员缺少原生沙箱时拒绝启动。成员只能为自己进行中的派工申请命令，由本任务的主控作一次性决定。内核在成员的独立工作树中隔离执行，认领和结果持久留痕，重启时不重复执行。
- Claude 的后台任务结束后，CLI 会自行开始新回合。适配器用 `self_turn` 通知内核，内核为它建立没有触发消息的正式回合，照常显示运行状态、记录步骤并发布回复；上一回合仍在保存时先暂存事件，任务已暂停时记录后立即中断。
- 登录失效和内容风控属于重试无效的失败，首次出现就停止自动重试，并给出处理办法。
- 额度有明确恢复时间时自动重试一次。其他后端明确耗尽时，成员额度问题转用户。模型切换由主控或用户显式决定。

[S0 实测](history/SPIKE_REPORT.md)记录协议版本、权限差异和失败现场（重跑探针会调用本机 CLI 并消耗额度）。

## 协作与合入

编排只有自主模式：任务内决策由主控做出，用户只在提出需求、最终合入、主控上交（`ask_user` 或仲裁 `escalate`）以及额度耗尽且无可替换模型时参与。回合结果只认适配器上报的 `stopReason`，提醒只由派工单与席位状态计算，不解析正文、日志或工具步骤。可能循环的路径都有上限：审查默认 3 轮，仲裁 `reopen` 每单最多 2 次。设计记录见 [编排层收缩重建](ORCHESTRATION_REBUILD.md)。

派活先约定完成标准和验收证据。主控直接招聘和解雇，额度受阻时才出现招聘决定卡。审查绑定派工单、轮次和候选 SHA。达到轮次上限后由主控仲裁，连续两个符合条件的主控回合未处理则转用户。缺席审查人不计作通过。独立复跑的环境未就绪或超时都不构成通过证据。

写成员使用外置工作树，未提交的用户改动留在主工作区。非 Git 任务同时仅允许一个写成员。路径绑定的虚拟环境应在候选工作树里重建。内核代提交和集成交付，冲突回派作者。合入用户分支或丢弃未合入工作须经用户确认。

## 回合检查点验收

- 在测试仓库雇佣写成员并发两个回合。进入成员时间线，检查已结束回合是否显示「回退」和「分叉」。用 `git for-each-ref refs/swarmide/checkpoints` 核对两个回合的 `before` 与 `after`。检查点用独立索引保存分支位置、暂存区和工作树，保存时真实索引与分支历史保持原样。
- 在主工作区保留一处未提交改动。在成员时间线选择旧回合，点击「回退」后用「取消」关闭，再用「回退并保留改动」确认。检查成员工作树、暂存区与分支位置仍是原值，向该成员发送新消息并核对上下文。内核开新引擎会话并带入所选回合前最多 12 条相关消息。看板保留原始记录及回退回执。
- 对同一回合选择「回退并还原文件」，检查成员分支、暂存区与 Git 跟踪的文件回到回合开始前。回合后新增且已暂存或提交的文件随还原移除，未跟踪或忽略的本地文件留在原处。若还原会覆盖这些本地文件，会提示冲突。还原中途写入失败时，已写入的文件会放回原状，暂存区和分支不变。主工作区仍保留步骤二的改动。回退回执里的 `recoveryRef` 指向还原前的状态，用于人工恢复。
- 选择历史回合的「分叉」并指定开始前或结束后。核对新任务的文件来自该检查点，源任务和主工作区保持原样。分叉任务的主控在独立集成工作树运行，已跟踪或已暂存的新文件会作为新任务的起始提交带入。之后雇佣的写成员也从这个起点创建工作树。

检查点覆盖拥有独立 Git 工作树的回合，包括写成员和分叉任务主控。普通主控直接使用用户目录时，纯聊天任务、无独立树的只读成员及上线前的旧回合均没有检查点。快照只采集 Git 索引已跟踪的路径，工作树读取跳过常见本机凭证路径。新增文件经 Git 暂存后进入下一次快照。已跟踪的嵌套仓库和子模块用单个 gitlink 记录提交，分叉留存该引用，已检出的嵌套仓库内部内容原地保留。若还原会改变已检出的 gitlink 或移除已合入的成员交付，可改用「回退并保留改动」或分叉。正常关闭内核会为执行中的回合保存结束检查点。可用 `npm run verify` 复验，内核测试使用真实的临时 Git 仓库。

Git 公共目录下缓存独立的工作文件索引，每仓库最多保留 16 个，捕获时清理闲置超过一天的索引。暂存树、影响文件转换的 Git 配置项或作用范围内的 `.gitattributes` 变化后重建索引，跟踪文件从工作树消失时也重建，以便再次出现时仍能采集。外部转换过滤器启用时使用一次性索引。Git 配置只按固定键名读取转换相关设置，过滤器只判断是否存在，不读取完整配置。缓存丢失后从当前 Git 暂存区重建，历史数据由隐藏 ref 保存。

## 终端与 Git 远端

内置终端按任务保留会话，在成员工作树、集成工作树或项目目录启动登录 shell。推送、创建 PR 和查看 CI 由用户在 Diff 视图触发。推送需二次确认且禁止强推。Git 与 gh 沿用本机登录状态。来源或目标仓库无法确定时，应用提示用户处理。参阅[终端与 Git 远端验收](TERMINAL_GIT_REMOTE_ACCEPTANCE.md)。

## 数据与指标

账户额度与上下文窗口含义不同。不同后端的 token 口径不用于横向排名，压缩收益须有同口径的前后读数。协议样本入库前须脱敏。

经验按工作区隔离（有 Git origin 时按规范化 `repo_key` 跨同源 clone 共享），分公共与成员作用域。会话按需读取详情。显式导出才会将经验写入项目目录。
