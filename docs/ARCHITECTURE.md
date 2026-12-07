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

三层工作区严格遵守单向依赖，由 `packages/kernel/test/architecture-boundaries.test.ts` 与 `scripts/check-size.mjs` 机械把关：

- **`packages/shared`**：纯契约层（领域类型、`RpcCommands`/`RpcEvents`、payload、人才与经验契约、归一化事件）。零 Node 内置模块、零 Electron、零对 kernel/desktop 的依赖。破坏性变更须同步提升 `CONTRACT_VERSION`。
  - Codex 协议类型：`packages/shared/src/codex-protocol.ts` 是运行时手写维护的精简子集；`npm run gen:codex` 用于从本机 `codex` CLI 生成临时完整快照以比对协议漂移，不直接写入运行时源码目录。
- **`packages/kernel`**：无头 Node 内核（运行于 Electron `utilityProcess` 或 `stdio`），是 SQLite 的唯一写者，界面重载与模型回合独立。
  - 传输层：Zod v4 声明式 MCP 工具注册表（`mcp/registry.ts` + `schema-normalize.ts` + `schemas/*`）与分领域同步校验 RPC 分发器（`rpc/dispatcher.ts` + `schemas/*` + `handlers/*`），并通过 `packages/kernel/test/dist-imports.test.ts` 守卫运行时外部依赖与 `scripts/install-mac.mjs` 打包白名单一致。
  - 内部依赖方向：`entry-* / kernel.ts` → `rpc / mcp` → `orchestrator / experience / talent / worktree / terminal` → `db / adapters / util`。
  - `packages/kernel/src/db/**` 严禁反向依赖 `orchestrator/`、`experience/` 或 `talent/`；`experience/` 与 `talent/` 严禁反向依赖 `orchestrator/`；`orchestrator/` 严禁直接依赖具体适配器实现或使用 `instanceof`；业务服务显式依赖具名 repo（`store.tasks` / `store.board` / `store.gates` 等），严禁绕过 repo 直调 SQL；生产源码（含 `import type`）保持 **0 循环依赖**，全部生产文件 ≤ 600 行（棘轮基线已清零 `{}`）。
- **`apps/desktop`**：薄主进程（生命周期与窗口）+ React 渲染进程（`MessagePort` 客户端、切片化 `SwarmStore` + `useSwarmControllers()` 控制器与 `TimelineView` 按事件 `kind` 注册表渲染 + 阈值自适应虚拟化），严禁直接 import `@swarmide/kernel`，渲染组件严禁直调底层字符串 RPC。

## 存储、Schema v5 与单向镜像

- **Schema v5 单一事实源**：`packages/kernel/src/db/schema.sql` 定义全部正式表、列、约束与索引（`meta.schema_version = '5'`）。核心运行路径严禁保留启动期 `ALTER TABLE`、历史字段回填或双轨兼容逻辑。
  - **稳定工作区成员身份（`members` 表）**：任务内 `seats.member_id` 外键指向稳定 `members.id`（主控与临时成员为 `NULL`），成员私有经验 `workspace_experiences` 按 `member_id` 建键，彻底消除跨任务同代判定与改名经验搬运。
  - **独立门禁投影表（`gates` 表）与不可变看板日志**：门禁状态统一写入 `gates` 表由 `GateRepo` 管理，`board_events` 挂有 `trg_board_events_immutable` 触发器机械禁止 `UPDATE`，回归纯追加审计日志；`ProjectionPublisher` 在微任务中合批下发任务摘要、待办与空闲成员快照，以及按派活 ID 上推的 `assignment/updated`。任务快照附带 `asOfEventSeq`，桌面按实体合并后到的更新。
  - **统一 Turn / Item 生命周期**：`TurnStream` 为回合内 `thought` / `text` / `tool` 分配确定性 `itemId`，通过 `turn/item`（`started → delta → completed`）与 `flushedItemIds` 同步与去重。回合消息和用户插话共用看板事件的 `kernelTurnId`。`board/page` 与看板推送共用摘要投影，展开历史过程时由 `turn/steps` 按回合读取原始条目及所属看板序号。回退预览通过 `checkpoint/get` 读取影响范围。
- **v5 空库启动**：检测到旧版数据库时，内核在独占锁与 WAL checkpoint 校验通过后将其完整备份至 `backups/<name>.v<old>-<ts>.bak`，并重建干净的 v5 空库。检测到更高未知版本号时，内核拒绝启动并保留原文件。本次升级的经验、画像、实测、成员和设置都从新库开始。
- **SQLite 唯一事实源与单向导出**：工作区经验 Markdown 镜像与 `roster.md` 托管区块均为 DB 单向导出产物；普通读取 RPC（`talent/list`、`fieldRecord/list`、`talent/profiles`、`experience/list`）不执行隐式磁盘回填或写库副作用。

- **经验与模型观测**：常驻提示只提供查阅方式，现有回合投递按相关性附上最多三则短摘录。主动查阅计数和自动召回事实独立记录，均只描述使用情况。模型执行统计按档位与岗位，从模型段、审查与回合事实投影至 `check_resources` 和画像详情。首审按实际投票模型和档位的组合统计，缺席和身份未知单列；返修与环境失败分别计量。手写实测由现有资料界面管理，成员工具列表省去常规画像写入。任务用 `task/metrics` 按需读取首审、已验收交付、各后端原始输出及报告覆盖、档案类 MCP 次数；计数只采集通过授权与参数校验的调用。

- **提审检查**：任务可用 `set_task_contract.deliveryChecks` 指定候选提交的根 npm 检查，与集成检查分别配置。`submit_for_review` 提交候选后立即返回，内核在后台用现有隔离运行器验证候选 SHA，任务归档或内核关闭时取消。确认的检查失败以 `delivery_preflight_failed` 退回作者，不发给审查人；检查期间候选、派活或检查约定有变化时，本次结果作废并同样退回。基线缺少检查脚本、候选改写了检查入口、检查超时或环境不可用时，提审记录带上对应状态。

- **派活和提审定位**：派活携带岗位路径样本及可见的工作树起点。提审沿用交付 Diff 的基线，记录候选提交的路径样本和验证证据，供投递、`board_read` 与经验召回复用。文件内容和完整 Diff 按需读取。

## 核心不变量与运行期故障恢复

- **任务内成员强隔离**：所有任务内成员引用均采用复合外键 `(task_id, seat_id)`，投递与提及表通过触发器强制仅允许指向当前任务中 `lifecycle = 'active'` 的成员。
- **保留运行期故障恢复**：清理历史兼容时必须完整保留所有运行期故障恢复能力——崩溃投递恢复（`unknown_outcome`）、`ask_user` 超时与自动采纳、未清理工作树重试队列（`pending_worktree_cleanups`）、镜像脏代重试（`dirty_gen > synced_gen`）以及 Antigravity 私有 home `.migrated` 权限保护。

## 引擎边界

- 三个后端的只读都由 CLI 自身强制：Claude 用工具白名单，Codex 用进程沙箱，Antigravity 用私有 home 里的拒绝规则（禁命令、写文件、联网）。宿主审批是第二道防线。即使从基线识别出验证命令，沙箱关闭时仍可能运行成员改过的测试。
- Antigravity 跑在应用私有的 home（`--gemini-dir`，按权限档分进程），不继承用户 `~/.gemini` 的全局放行；规则写在 `config/config.json` 的 `globalPermissionGrants`，ACP 下 `settings.json` 的 `permissions` 不生效。各 home 的会话目录链接到同一个共享存储，成员换权限档后仍能原生恢复。自动编辑的沙箱兜底用终端沙箱加 `proceed-in-sandbox`，沙箱外重试回到宿主审批，不走 agy 的 auto 审核。登录走系统钥匙串，与本机 agy 共用。原生恢复失败或缺少压缩能力时，可用近期看板进展接力。
- Codex 中断可能留下工具进程。无法唯一确认残留进程时冻结对应工作树的写锁。成员会话裁剪插件与 MCP 时保留 swarm MCP 和网关配置。应用使用私有 Codex home，并在初始化时沿用本机配置和文件凭证。
- 主控完全放行时可写成员跟随权限。只读成员保留只读。额度耗尽后可等待或显式换模型，应用没有自动跨后端回退。

[S0 实测](SPIKE_REPORT.md)记录协议版本、权限差异和失败现场。

## 协作与合入

派活先约定完成标准和验收证据。审查以确切提交和声明的架构前提为准。独立复跑的环境未就绪或超时都不构成通过证据。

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

[早期里程碑与验收证据](history/V1_MILESTONES.md)
