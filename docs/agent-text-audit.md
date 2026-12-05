# 面向智能体的文本审计

基线为 `973a6bf`。字节按 Git 文件原始 UTF-8 计算。代码文件数字包含实现，供核对定位。固定系统提示另按 `Buffer.byteLength` 测量。表中的行号和章节指基线。A 为已有代码、类型或测试保障的重复陈述，可删。B 为能补上回归检查的规则，检查落地后再删。C 为需要判断的指导、操作入口、实际投递的数据或历史证据。C 是候选范围，评测按任务相关性取舍。文中的 A/B/C 分类与消融的 A/B/C 条件各有含义。

`git ls-files` 在基线只列出下列三份 Markdown，未找到 AGENTS、CLAUDE、技能或 Cursor 规则。README 与 docs 是按需查阅的文件。`session-pool.ts` 将系统提示交给各引擎，`mcp/tools.ts` 经 tools/list 提供工具说明，邮箱文字经 send/steer 投递。动态任务约定、岗位章程、经验条目及用户消息仅记录模板和来源。交互卡仅面向用户，未纳入提示词减量。

| 文件 | 基线字节 | 文本入口 |
|---|---:|---|
| README.md | 4798 | 启动、命令、产品入口 |
| docs/ARCHITECTURE.md | 35267 | 设计、约束、里程碑 |
| docs/SPIKE_REPORT.md | 31298 | 版本绑定的 S0 实测 |
| packages/kernel/src/orchestrator/prompts.ts | 11252 | buildSystemPrompt、formatMailboxBatch |
| packages/kernel/src/mcp/tools.ts | 15562 | 工具与字段描述 |
| packages/kernel/src/orchestrator/assignment-flow.ts | 50862 | 派活、验证、审查、冲突 |
| packages/kernel/src/experience/service.ts | 37492 | 经验索引、反思提示 |
| packages/kernel/src/orchestrator/decision-reviewer.ts | 6557 | TypeSafe 审核题与评分准则 |
| packages/kernel/src/orchestrator/session-pool.ts | 42565 | 摘要接力 |
| packages/kernel/src/orchestrator/mailbox-scheduler.ts | 33349 | 停滞、熔断、邮箱 |
| packages/kernel/src/adapters/agy.ts | 27976 | systemPrompt.append、prompt、/compact |
| packages/kernel/src/adapters/claude.ts | 24122 | --append-system-prompt、消息 content |
| packages/kernel/src/adapters/codex.ts | 33170 | developerInstructions、turn 输入 |

适配器其余文件检查范围为 approval-raw.ts（2158 B）、bins.ts（3841 B）、claude-sandbox.ts（3294 B）、codex-home.ts（1639 B）、types.ts（6154 B）。对应为审批参数解析、路径查找、沙箱配置、配置目录与类型，未找到独立的模型指令。

## 仓库文档

| 位置 | 陈述 | 类别、依据与去向 |
|---|---|---|
| README 3–6 | 本地桌面应用、三家 CLI、复用工具链及凭证原则 | C，产品入口，保留一段及设计和实测链接。凭证意图见架构 §11。 |
| README 10–27 | macOS、Node 24、CLI 前置；安装依赖、兼容 Electron 二进制、构建和启动 | C，使用入口，脚本见根 package.json。 |
| README 25 | 安装须由干净提交发起，先验证后替换 | A，install-mac.mjs 与 verify-workspace.mjs；保留安装入口及运行中断影响。 |
| README 29–41 | typecheck/test/verify/dev/gen/probe/schema 入口、探针真调用及样本脱敏流程 | C，保留入口；探针细节移到实测页。 |
| README 43–50 | 包职责、构建文件、UI 技术、数据库和 MCP 属性 | A，workspace package.json、build.mjs、架构 §2–4；保留源码导航。 |
| README 55 | 活跃提及、双路由、草稿保留和独立岗位身份 | A，store-router.test.ts、kernel-v03-r1.test.ts 与桌面提及测试。 |
| README 56 | 原生 CLI、审批、压缩、指标和独立额度 | A，三套 replay 测试、approval-noise.test.ts、适配器及限额调度；V1 无自动回退保留在设计。 |
| README 57 | 招聘、盲写、轮次和阻断项降级、停滞和熔断 | A，orchestrator.test.ts、kernel-v03.test.ts、review-escalation.test.ts、sanitizer。 |
| README 58–59 | 审查复跑沙箱、候选绑定的集成检查 | A，review-checks.ts、integration-checks.test.ts；适用边界留架构。 |
| README 60–61 | 工作树、提交与合入；人才库、搜索 | A，worktree.test.ts、roster.test.ts、schema.sql；机制详表删。 |
| README 62 | V1 取舍 | C，设计 §1 是统一入口。 |
| ARCH §1 | 本地单聊到协作、用户拍板的功能边界及 CLI 原生授权 | C，保留原意。Node/Electron 依赖、路由与无回退细节归相应章节。 |
| ARCH §2 | 独立内核、RPC、无头、CLI 子进程组、一次性 MCP 身份 | C，保留拓扑与恢复语义。精确帧和隔离行为见 stdio-rpc-e2e.test.ts、mcp-isolation.test.ts。 |
| ARCH §3 | 静态岗位所有权、双方同意与版本增长规则 | C，动态岗位归派活。删除 S0 固定分工，保留破坏性契约变更须同步提高 CONTRACT_VERSION。兼容性需要按契约用途判断。 |
| ARCH §3 | UI 只经 RPC、内核无 Electron 依赖 | B，用运行时导入与依赖声明测试锁住进程边界，再删目录表内命令式重复。 |
| ARCH §3 | 生成协议只能按官方生成器重建；Bundler 模块解析 | C，保留仅由 gen:codex 生成、禁止手改。生成输出依赖本机 CLI 版本；Bundler 配置细节归 tsconfig 和 build.mjs。 |
| ARCH §4 | 外键与活跃触发器、唯一 handle/主控、硬门禁、幂等消息、搜索分词 | A，schema.sql、db-v2.test.ts、store-router.test.ts；以约束入口代替复述。 |
| ARCH §4 | 内核单写者、原生记录仅引用 | C，保留架构前提，见 db/store.ts 和 session-pool.ts。 |
| ARCH §5.1–5.3 | 三家启动方式、权限映射、只读差异、沙箱与宿主审批、Codex 隔离和 magpie | C，保留不可互换的权限与诊断边界。A，逐项启动 flags、配置字段和易漂移的策略细目归 adapters、claude-sandbox.test.ts、approval-noise.test.ts、codex-home.test.ts。 |
| ARCH §5.4 | 插话、恢复、压缩、中断和无法识别残留进程时冻结工作树 | C，保留失败边界，见 replay、session-resume.test.ts、review-regressions.test.ts。 |
| ARCH §5.5–5.6 | 模型与推理档位、额度来源、显式换人 | C，保留不自动换模型的设计；接口字段归适配器和 metrics.ts，版本数据归历史。 |
| ARCH §6 | 职位、任务和审查状态机；阻断证据要求 | C，保留生命周期关系；A，状态值来自 domain.ts，审查校验见 review.ts、assignment-flow.ts。 |
| ARCH §7 | 提及候选、发送前路由、失效草稿、同工作区新身份 | C，保留跨 UI/DB 用户语义；A，精确接口、行号与触发器归 RPC、schema 和 store-router.test.ts。 |
| ARCH §8 | 邮箱、调度、停滞、熔断、复跑 | C，保留机制关系；A，工具列表、固定计数、过时的系统提示说明由 tools.ts、mailbox-scheduler.ts、prompts.ts 维护。 |
| ARCH §9 | 外置工作树、代提交、依赖准备、串行合入、过期保护、清理和非 Git 降级 | C，保留隔离、授权与失败边界；A，路径和命令细节见 worktree 实现、worktree.test.ts、integration-checks.test.ts。 |
| ARCH §10 | 指标估算、缺失、额度与上下文分离、同口径压缩 | C，保留如何解读，精确协议样本归 S0 历史，类型见 metrics.ts。 |
| ARCH §11 | 凭证、隔离审批、重启过期、批量与孤儿清理 | C，保留安全设计。A，执行细目归 policy、审批状态机、mcp-isolation.test.ts。 |
| ARCH §12 | RPC 帧、版本检查、连接内事件序号 | A，rpc.ts、stdio-rpc-e2e.test.ts，保留协议入口；S0 假内核阶段建议归历史。 |
| ARCH §13 | M1–M5 分工、退出条件、验收证据 | C，历史，移出当前架构。 |
| ARCH §14 | 协议漂移、agy 只读、Codex 残留进程、并发、提及语义、订阅风险 | C，保留具有操作影响的风险边界，例如 Codex 残留进程和 agy 只读保障；旧分级表及与代码重复的处置说明已删。 |
| ARCH §15 | 私有镜像、作用域、索引、条数、去重、审计撤销、软失效与导出 | A，experience.test.ts、service.ts 与 EXPERIENCE_LIMITS；C，保留用户授权边界和按需读取设计。 |
| SPIKE §0–1 | 协议版本、模型、实验摘要与能力矩阵 | C，归档保留能力矩阵、原始证据和测试条件，删重复摘要表。当前能力以适配器及测试为准。 |
| SPIKE §2 | Claude 审批 flag、终止、插话、压缩、MCP、只读和额度帧 | C，历史，含审批 flag 的负面样本。当前行为参见 replay-claude.test.ts 和 claude-sandbox.test.ts。 |
| SPIKE §3 | Codex 初始化、审批、恢复、压缩、中断、插件、MCP 和沙箱 Git | C，历史，含未触发压缩通知及残留进程实验。当前行为见 replay-codex.test.ts、codex-home.test.ts。 |
| SPIKE §4 | ACP 初始化、模式、MCP、审批取消、用量与压缩、只读、额度 | C，历史，含只读边界。当前行为见 replay-agy.test.ts。 |
| SPIKE §5 | SQLite 复合外键实验 | C，保留历史证据；当前约束见 schema.sql 与 db-v2.test.ts。 |
| SPIKE §6–8 | D1/D2 处置、探针误差和限制、Claude 与 agy 沙箱实证 | C，保留实测过程、负面结果和局限；A，删除归档中的现行实现复述和旧阶段补测指令。代码入口见 adapters/ 与 spike/。 |

## 产品运行时文本

| 入口（基线） | 陈述 | 类别、依据与去向 |
|---|---|---|
| prompts 11–57 | 来源序号、审查正文截断及索引、关联记录、附件路径、职位元数据 | C，运行时数据和获取入口，保留。 |
| prompts 60–81 | 主控待裁决、交付验证顺序、证据归属、等待复跑通知、超时结果口径 | C，事件发生时的操作指南；决策见 lead-full-access.test.ts，验证见 delivery-verification.test.ts。 |
| prompts 91–103 | assignmentId、round、reviewedSha、previousDeliverySha、diffBaseSha 与勿向用户复述 | C，模型调用所需数据和表达判断，保留。 |
| prompts 108–117 | 身份、章程、所有权、禁止路径、任务约定 | C，按任务注入；权限与任意路径禁止条款不同，保留。 |
| prompts 118 | 静默更新、需行动才定向、说明下一步 | C，何时投递需判断；silent 的实际效果由 kernel-v03.test.ts 覆盖。 |
| prompts 120 | 择岗、尊重用户、独立审查；中文名；派活给出证据和范围但留实现余地 | C，主控判断；岗位命名还见 propose_staffing.handle。 |
| prompts 120、125 | 按关联度保留、按需 compact/reset、用记录核实、用量只当观测；回复的内部标识和序号 | C，时机和对外措辞依赖判断，保留。 |
| prompts 121–127 | 完全放行与普通招聘；成员提问、审查升级、额度受阻的路由 | C，权限机制已有，工具选择与自主决策仍需要提示。见 lead-full-access.test.ts。 |
| prompts 124–125 | 完成标准、集成检查、上下游依赖、引用授权、额外一轮和仲裁 | C，决策时机保留；A，额外一轮仍须独立审查由 assignment-flow.ts 守卫，decision-inbox.test.ts 覆盖额外轮交付的自审拒绝。 |
| prompts 128 | 通过 MCP 交接；成员不手动 commit/push；允许在职责内自主设计 | C，明确告知操作路径。policy 对受审批调用、Claude 沙箱对指定模式生效，另有 HEAD 检测；未证明全部模式都拦住实际副作用，保留 Git 文案。 |
| prompts 129 | 首轮与复审摘要、读取指定序号、一句确认、结果摘要优先 | C，依赖证据与表达判断，保留。 |
| prompts 130 | 何为 blocker 或 suggestion，尊重架构前提 | C，语义归审查人判断。证据字段完整性单独验证。 |
| prompts 131 | 准备依赖、准备候选、原生验证、提交实际命令与退出码、日志脱敏、比较 SHA | C，操作顺序、真实性与脱敏需保留；A，失败不开审查由 assignment-flow.ts 和 delivery-verification.test.ts 保证。 |
| prompts 106–136 | 角色固定文字控制增长 | B，固定数据预算覆盖 lead/member × 完全放行，另验证动态章程、约定和经验仍注入。 |
| MCP board_post/read、handoff | 静默语义、精确序号及 cursor、步骤过滤、交接目标 | C，工具发现与选项用途；A，静默及过滤的实际执行见 kernel-v03.test.ts。 |
| MCP prepare_delivery_check / submit_for_review / run_review_check | 先准备提交、复验、原生检查、真实日志、按轮写摘要、复跑通知 | C，调用指南保留。A，失败返回机制见 delivery-verification.test.ts，与系统和事件提示重复处可精简。 |
| MCP review_verdict | blocker 语义、选用 stopReview、确切候选和轮次 | C，保留语义、协作判断和参数来源。 |
| MCP review_verdict | file、line、repro、why 缺任一即降级 | B，补齐每个字段的降级回归测试，再移除描述中的机器规则。两个有效性层次见 tools.ts 与 review.ts。 |
| MCP dispute / ask_user / request_staff / report_done / submit_brainstorm | 争议、提问及主控路由、请求招聘、代提交完成、盲稿 | C，工具用途和可见性边界；A，成员不能直接招聘由 toolsForRole 控制可见性，server.ts 调用 isToolAllowedForRole 拦截直接调用，mcp-isolation.test.ts 复验。 |
| MCP experience_search/get/record/promote | 搜索范围、角色限制、查阅详情、可复用经验、各 action 条件与字段用途 | C，保留用途和参数指引；A，写入频次、长度、role/scope 由 service.ts 和 experience.test.ts 强制，覆盖成员已知条目 ID 时对其他岗位和公共经验的修订及失效，工具主描述中的角色和限额已删。 |
| MCP seat_context / set_task_contract / propose_staffing | 空闲会话管理、reset 效果、集成检查、招聘审批及中文名 | C，调用及判断；A，字段和值域在 schema、集成检查和完全放行测试。 |
| MCP pending_decisions / resolve_decision / retry_seat / resume_collaboration | 裁决列表、决定动作、配额换模型、失败重试和解冻 | C，按状态选择操作的提示，权限实际由 lead-full-access.test.ts 覆盖。 |
| MCP assign / dismiss / rename_seat / start_brainstorm | 派活证据、refs、额外轮、解雇、改名、盲写 | C，产品入口及参数作用；A，改名传播见 experience.test.ts，额外轮的上限归 assignment-flow.ts。 |
| MCP arbitrate_review / accept_and_merge | 仲裁理由和索引、审查通过后合入确切提交 | C，保留理由与调用条件，状态机见 assignment-flow.ts 与 review-escalation.test.ts。 |
| MCP switch_model / draft_field_record / sync_worktree | 显式切换、用户确认写入实测、同步及 stash 风险 | C，工具结果与授权需要知悉；实际约束见 session-pool.ts、worktree.test.ts。 |
| assignment-flow | 自动同步冲突需处理、准备提交回执、失败复验、评审证据及引用、汇总阻断、仲裁与集成冲突、完成回执 | C，动态反馈及当前下一步。见 delivery-verification.test.ts、worktree.test.ts、review-escalation.test.ts。 |
| experience/service 133–159 | 索引、未展开计数、详情按需读取、各岗位可复用经验举例、反思触发 | C，保留经验索引和按岗位判断；A，增改过期、可缺省 paths、每回合限额已有工具 schema、服务与测试，本轮保留该注入模板，超出派活指定改动文件。 |
| decision-reviewer 29–56 | 写入工作区或临时区、避开凭证及网络、避免破坏性或混淆命令；各正反例 | C，灰区语义需要模型；policy 与 ai-auto-approval.test.ts 有硬门禁及失败回退，无法覆盖任意脚本效果，原样保留。 |
| session-pool / mailbox-scheduler | 接力包、停滞和熔断原因、恢复动作 | C，动态事件和操作路径，见 session-resume.test.ts、scheduler-concurrency.test.ts。 |
| adapters/claude、codex、agy | 传递系统提示、原生消息和图片；agy /compact | C，协议输入及动态文字。三家无额外的岗位指导，协议见 replay 测试。 |

### 其余投递、审批回执与探针

| 文件 | 基线字节 | 陈述、类别与依据 |
|---|---:|---|
| packages/kernel/src/orchestrator/delivery-verification.ts | 5623 | C，失败通知、重验动作与作者日志，依据 delivery-verification.test.ts。 |
| packages/kernel/src/orchestrator/gates.ts | 18749 | C，额度受阻和重试、提问与裁决回执，依据 lead-full-access.test.ts、decision-inbox.test.ts。 |
| packages/kernel/src/orchestrator/brainstorm.ts | 5909 | C，只读盲写的主题和参与者名单投递给参与岗位；收齐后将揭晓通知、主题及方案数投递主控。草案和要点来自参与岗位。只读与揭晓时机见 BlindBrainstorm、会话权限和 orchestrator.test.ts。 |
| packages/kernel/src/orchestrator/review-checks.ts | 7526 | C，审查复跑的命令、状态和日志通知投递给审查岗位；启动后的等待提示及列表用途见本文件和 tools.ts，候选约束见 delivery-verification.test.ts。 |
| packages/kernel/src/orchestrator/review-check-runner.ts | 8942 | C，基线 29、122、144–145 行报告找不到 npm、需要 macOS 沙箱及环境准备异常，供审查人恢复复跑条件。65、95–98 行报告日志截断、超时、取消、沙箱或命令不可用，并附可见日志，供审查人区分环境失败和候选失败。142 行在复跑未通过且未复用依赖时提示按候选提交准备依赖，依赖缺失与否仍需查看日志。候选与本地依赖是否匹配由 hasMatchingDependencies 判定，复跑类别由 ReviewCheckResult 表达。review-checks.ts:83–95 把这些输出写入结果通知并投递审查岗位，#150 的 tsc 缺失回执即为实例。 |
| packages/kernel/src/orchestrator/coordinator.ts | 22577 | C，MCP 角色与权限错误、当前任务和岗位校验失败，模型可能据回执修正调用；权限入口由 mcp-isolation.test.ts 与 lead-full-access.test.ts 复验。 |
| packages/kernel/src/orchestrator/approvals.ts | 14715 | C，宿主批准或拒绝原生工具调用；拒绝原因随 adapter.respondApproval 返回给引擎。保留判定结果、用户反馈及策略原因。 |
| packages/kernel/src/orchestrator/policy.ts | 13506 | C，解释只读、硬门禁、越界或 Git 命令受阻原因；审批决策调用 policy，测试见 policy-shell.test.ts 和 ai-auto-approval.test.ts。 |
| packages/kernel/src/mcp/server.ts | 7160 | C，MCP 工具目录、角色拒绝和工具执行错误用于模型理解接口及失败；见 mcp-isolation.test.ts。 |
| packages/kernel/src/orchestrator/roster-service.ts | 45648 | C，招聘计划、增援、岗位变更及实测草稿，是任务事实；依据 kernel-v03-r1.test.ts、experience.test.ts。 |
| scripts/spike/claude-probe.mjs | 12718 | C，记忆标记、恢复、允许及拒绝写操作、中断及插话、压缩、MCP、只读，指定动作是实验输入。见 S0 §2。 |
| scripts/spike/codex-probe.mjs | 19092 | C，流式回合、审批、记忆标记、插话、中断残留、压缩与沙箱 Git；见 S0 §3。 |
| scripts/spike/agy-probe.mjs | 14892 | C，选模型、记忆标记、MCP、审批/中止、压缩和只读；见 S0 §4。 |
| scripts/spike/claude-perm-explore.mjs | 1701 | C，写允许文件的审批实验输入；见 S0 §2.1。 |
| scripts/spike/claude-sandbox-probe.mjs | 7453 | C，沙箱行为的固定命令和要求；见 S0 §8.1。 |
| scripts/spike/agy-sandbox-probe.mjs | 2604 | C，沙箱行为的固定命令和要求；见 S0 §8.2。 |
| scripts/spike/codex-trim-explore.mjs | 1924 | C，裁剪配置探针，供 S0 §3.5 复核。 |
| scripts/spike/mini-mcp.mjs | 2370 | C，调用测试工具并返回随机标记的描述；见 S0 §2.5、§3.6、§4.3。 |

以 `insertDelivery`、`appendEvent`、适配器 send/steer、审批回执和 MCP 调用回执反查来源。用户消息、岗位报告和原生模型输出按任务动态生成，已核对 mailbox-scheduler.ts、turn-stream.ts（8306 B）和 db/board-queue-repo.ts 的转发路径。integration-checks.ts（5710 B）的候选检查回执、kernel.ts（3892 B）的界面事件没有主动投递给岗位，但保存在看板的回执仍可随 board_read 或摘要被读取，属 C 类状态证据。

探针文字的作用是固定实验输入，按 [S0 历史报告](history/SPIKE_REPORT.md)追溯。回放夹具是实测记录，保留原始行为证据。工作区与用户环境中的个人规则和记忆不属于 Git 基线。

## 落地与对照

| 检查（随 npm test 运行） | 回归边界 |
|---|---|
| architecture-boundaries.test.ts | 扫描两包生产源文件的静态运行时导入（含字面量动态导入和 require）与 package.json 依赖声明。拒绝内核依赖 Electron/桌面、桌面直接导入内核。类型导入或动态拼接路径未纳入扫描。 |
| agent-prompts.test.ts | 固定输入下主控/成员四种组合分别受 UTF-8 预算约束，主控上限 2300 B、成员上限 1900 B。单独覆盖动态章程、任务约定和经验继续注入。 |
| experience.test.ts | 在同工作区用已知 ID 尝试修订或失效公共及其他岗位条目，四种越权操作均被拒，记录未变化。 |
| decision-inbox.test.ts | 允许额外轮的派活拒绝作者指定自己为审查人，也拒绝作者直接给该交付出具通过结论。 |
| review-escalation.test.ts | 从 MCP 提交分别缺 file、line、repro、why 的阻断项，断言四项都降级、证据留在审查记录、该轮接受。完整阻断项仍由同文件原有案例验证。 |

保留召集岗位、Git 交付、审查分级和故障处置中依赖现场判断的提示。架构文档去除了生成类型、配置和协议细节的复写，旧里程碑及验收证据随历史文档保留。产品文本按机制和回归证据处理。仓库文档的评测后去向见下节。

## 评测后去向

预登记 §6 比较两任务合并的中位数，额外文本至少要带来 2 分增益。18 次自动化评分全满，36 份独立盲评均有效。A/B/C 中位数为 9/8.5/9，A−B 为 +0.5，B−C 为 −0.5。两套增量都未达到保留门槛，三份目标文档实际打开均为 0 次。较大文本集的降幅也未达到 1 分的有害标记阈值。评测测量仓库中按需读取的文档，三组使用同一根 `CLAUDE.md`，未检验自动注入这些文档的效果。当前仓库仍无根 Agent 规则文件。

| 条件增量 | 删除的重复或过时指导 | 最终保留及依据 |
|---|---|---|
| A 相对 B · README | 已删除功能清单、工作区实现表及分散的开发命令索引。审批、工作树、工具链和命令定义分别由内核、类型和 package.json 承担。 | 启动顺序、Electron 安装脚本缺失时的操作、重装中断会话和数据位置面向实际安装者。脚本自身无法告诉尚未启动的用户何时执行。 |
| A 相对 B · 架构 §3、§4、§6、§12–14 | 删固定目录分工、DDL 清单和逐字段 RPC/状态机说明。schema、共享类型及边界测试执行这些约束。删旧风险评级表与当前代码重复的处置条目。 | 保留契约升版与生成来源，兼容性和生成来源需维护判断。单写者是评审前提。里程碑计划、原验收条件与证据链接保留在历史文档，可追溯开发阶段。 |
| A 相对 B · S0 报告 | 删与各实验重复的摘要表、D1/D2 当前实现复述、旧阶段补测指令及旧调度数字引用。 | 保留版本、实测条件、失败帧及判定限制。例如 Claude 自动后台化使首轮中断样本失效，Codex 的首条压缩读数不能估算收益，SQLite 删除触发器后仍由复合外键拒绝跨任务投递。这些观测和局限无法从当前实现回推。入口另外保留探针调用额度说明。 |
| B 相对 C · 架构 §1、§2、§5 | 删除启动 flags、权限映射配置、异常判定分支与实现说明的复写。适配器和回放测试给出精确字段。 | 保留产品范围、跨进程关系、只读保障来源、会话接力、Codex 残留进程与写锁、额度无自动回退。这些边界决定跨后端设计和用户应如何处置。 |
| B 相对 C · 架构 §7–9 | 删除路由分支清单、邮箱/并发计数、停滞与熔断流程、回合和合入状态机复述。源码入口为 composer、mailbox-scheduler.ts、assignment-flow.ts 及 worktree/manager.ts。 | 保留审查须依确切提交及架构前提、未就绪与超时不算通过、外置工作树与非 Git 降级、确认合入和丢弃、路径绑定环境需重建。这些内容解释用户何时能操作和什么证据有效。 |
| B 相对 C · 架构 §10、§11、§15 | 删除监控字段与展示状态、审批执行细目、经验 CRUD 和镜像格式复写。代码证据见 metrics、approvals.ts、experience/service.ts。 | 保留同口径比较、样本脱敏以及经验隔离和用户授权导出的原则。它们约束指标解释、样本发布和项目数据边界。 |

### 重复失败的回归去向

| 报告 §7 | 落地与证据 |
|---|---|
| F1 · 夹具继承宿主坏环境 | `worktree.test.ts` 的 `initTempRepo` 为初始化传独立环境。回归先注入坏环境，再初始化并断言 Git 读取原始 HEAD、正确识别仓库和创建两棵工作树。以行为测试覆盖，避免对合法的默认环境调用做全局文本检查。 |
| F2 · 显式 Git 环境被二次净化 | `gitExec passes an explicit environment through to git` 用子进程的实际输出检查 PATH、LC_ALL、GIT_TERMINAL_PROMPT 和显式配置值，且宿主独有变量未被合入。 |
| F3 · 误删无关变量 | Git 回归确认两种默认环境都剥离 GIT_CONFIG_COUNT、GIT_CONFIG_PARAMETERS 和数字下标的 GIT_CONFIG_KEY_n / GIT_CONFIG_VALUE_n，gitEnv 另剥离六个已知 repo-pinning 变量。两种环境均保留 GIT_NAMESPACE、GIT_PREFIX、非数字下标的 GIT_CONFIG_KEY_CUSTOM 及普通变量。 |
| F4 · 临时仓库未清理 | `worktree.test.ts` 创建临时目录时即注册 `t.after`，覆盖仓库、工作树和 Git shim，断言失败也运行回收。 |
| F5 · 主控先运行仍要保留完整成员额度 | `scheduler-concurrency.test.ts` 新增主控先运行的反向用例，同后端和其他后端成员均实际开启回合。原测试覆盖成员先占满且主控仍可进入，以及同后端主控并发上限。 |
| F6 · 误用招聘回合验证准入 | 先按主控会话结束招聘通知并等待空闲。测试用主控会话标识、请求内容与新 turnId 确认真正的主控回合运行后再派发成员请求。 |
| F7 · 未用导入和掩盖类型问题的强转 | 新用例复用类型化 helper，无 `never` 或 `any` 类型强转。全仓严格类型检查覆盖编译契约，未用导入与强转是否必要仍由代码审查判断，未引入全仓风格门禁。 |

| 文本 | 基线字节 | 精简后字节 |
|---|---:|---:|
| README.md | 4798 | 784 |
| docs/ARCHITECTURE.md | 35267 | 2627 |
| docs/SPIKE_REPORT.md | 31298 | 196 |
| docs/history/SPIKE_REPORT.md | — | 29405（实验记录，删除重复摘要和当前实现复述） |
| docs/history/V1_MILESTONES.md | — | 2405（里程碑与验收记录） |
| prompts.ts（文件） | 11252 | 11198 |
| tools.ts（文件） | 15562 | 15304 |
| 系统提示，主控普通 / 完全放行 | 2026 / 2284 | 1999 / 2257 |
| 系统提示，成员普通 / 完全放行 | 1787 / 1876 | 1760 / 1849 |
| 主控 MCP 工具和字段描述合计 | 7949 | 7674 |
| 成员 MCP 工具和字段描述合计 | 4217 | 3942 |

系统提示字节与预算采用同一短标题、岗位名和空动态数据。MCP 描述字节解析 `toolsForRole` 的顶层工具和递归字段 description，省略 schema 结构与 JSON 包装。
