# 编排层收缩重建（C 方案）

状态：**已完成（2026-12-09），本文转为历史设计记录**。冻结基线 `freeze/pre-plan-c`（`72e21af`）。

原计划完成后删除本文；因内核源码与测试注释按节号引用本文（如 `util/assignment-transitions.ts` 引用 §3、`command-requests.ts` 引用 §8），改为保留，正文不再修改。现行规范以 [AGENTS.md](../AGENTS.md) 为准，长期结论见 [ARCHITECTURE.md](./ARCHITECTURE.md)「协作与合入」「引擎边界」。下文中的"当前""目前"均指编写时（2026-12-08 至 12-10）。

| 步骤 | 结果 | 落点 |
|---|---|---|
| 0 冻结 · 1 确认规格 | 完成 | tag `freeze/pre-plan-c`；第 13 节 |
| 0b Codex 凭证可读 | 完成 | `db18d9c`：Codex 权限档按 `SANDBOX_DENY_READ` 禁读，`replay-codex.test.ts` 校验配置（第 8 节 12-09 实测表中 Codex 可读 `~/.ssh` 为修复前结果） |
| 2 场景回放 | 完成 | `orchestration-rebuild-scenarios.test.ts`（场景 1–5、7、10–13）；场景 6 见 `delivery-verification.test.ts`，8 见 `lead-autonomy.test.ts`，9 见 `merge-crash-recovery.test.ts`，14 见 `replay-codex.test.ts` |
| 3a 派工单转换表 | 完成 | `e7ea2b5`；后续投递与席位运行态也按同一方式收口（`2460ede`） |
| 3b 拆分 `isLeadFullAccess` | 完成 | `fea7c7e`；遗留的 `lead_full_access_handover`、`StaffingRow.permission` 已在步骤 8 删除 |
| 3c 成员命令审批 | 完成 | `0ce7d8c`、`db18d9c`；代执行改用真实 HOME 见 [CAPABILITY_GRANTS.md](./CAPABILITY_GRANTS.md) 第 5 节 |
| 4 仲裁与状态提醒 | 完成 | `f18b3a5` |
| 5 编制简化 | 完成 | `eb8e8e1`：`roster_change` 闸门、`revise_roster` 与 roster-change 四个文件已删除 |
| 6 交付检查合并 | 完成 | `16fc15b`：`verifying` 由内核驱动，三个检查工具已删除 |
| 7 删除零使用工具与推断逻辑 | 完成 | `3a7b7ef`：第 5、9 节所列工具与推断逻辑均已删除 |
| 8 统一升级 | 完成 | `0d283d7`：schema v9（`scripts/migrate/schema-v9.sql`、离线迁移 `plan-c-v8-to-v9.mjs`，保留 jev 设置），契约升至 0.10.0（此后 0.11.0 属其他改动）。"人工跑通真实任务后再装机"无法从仓库核实，现可用 `npm run headless` 复验 |

放弃或改变的决定：第 5 节"主控未宣告完成"不作为提醒条件；删除防乒乓熔断后成员间往来不设次数上限（已接受的残余风险，由"无人在干活"与仲裁上限兜底）；"完成后删除本文"改为保留（见上）。规格范围内无剩余事项。

## 1. 背景

契约 v5 落地后（2026-12-07 至 12-08），修复类提交占比由约 27% 升至 50%，期间契约版本 0.4 → 0.9、schema v5 → v8。按修复改动行数统计，问题集中在编排层（派工/审查/交付检查约 820 行、回合/会话生命周期约 450 行、其它编排约 450 行），CLI 适配器与 worktree 合计不足 200 行。结构性原因有三：

1. **派工单状态没有单一入口**：7 个状态由 4 个文件中的 12 处直接改写（`assignment-flow.ts`、`assignment-review.ts`、`seat-ops.ts`、`checkpoints.ts`），没有转换表。`briefed` 状态从未被写入，只被读取。
2. **靠推断判定状态**：回合结束时翻工具步骤推断成员失败（`findUnresolvedToolError`），用正则推断沙箱受限（`sandbox-limitation.ts`），用 `stallStage` / `pingpongCount` 计数推断卡住，计数器在 9 个编排文件中手动清零。
3. **自主与非自主两套行为**：`isLeadFullAccess` 在 16 个文件中分叉决策归属、成员权限、自动审批、提问超时和额度重试。

另外，审查超轮后的 `reopen` 每次把轮数上限再放宽 `maxReviewRounds`，没有总次数上限，可能无限循环。

## 2. 原则

- **只有自主模式**：任务内部决策一律由主控做出。用户只在四个时刻参与：提出需求；最终合入主分支（`merge/preview` → `merge/check` → `merge/apply`）；主控主动上交（`ask_user` 或仲裁选择 `escalate`）；额度耗尽且无可替换模型。用户随时可以插话或接管，但内核不为等待用户而停下任务内部流程。
- **只认状态，不做推断**：回合结果只取适配器上报的 `stopReason`；提醒由派工单和席位状态直接计算，不解析工具步骤、日志或正文。
- **单一转换入口**：派工单状态只能经 `WorkflowRepo.updateAssignment` 改变，按 `util/assignment-transitions.ts` 的转换表校验，非法转换抛错，不静默修正。
- **有界**：每条可能循环的路径都有硬上限，到达上限后必有出口。

## 3. 派工单状态机

状态（8 个）：`working`、`verifying`、`in_review`、`changes_requested`、`arbitrating`、`needs_user`、`accepted`、`cancelled`。删除 `briefed` 和 `escalated`。

| 当前状态 | 事件 | 发起方 | 守卫条件 | 下一状态 |
|---|---|---|---|---|
| — | `assign` | 主控 | 目标席位在岗 | `working` |
| `working` / `changes_requested` | `submit` | 作者 | 有候选提交 | `verifying` |
| `verifying` | `check_passed` / `check_unavailable` | 内核 | 候选 SHA 未变 | `in_review` |
| `verifying` | `check_failed` | 内核 | 自上次送审以来第一次确认失败 | `working` |
| `verifying` | `check_failed` | 内核 | 自上次送审以来累计失败达到两次 | `arbitrating` |
| `verifying` | `candidate_changed` | 内核 | 检查期间候选或约定变化 | `working` |
| `in_review` | 作者再次 `submit_for_review` | 作者 | 本轮还没有审查结论，且候选有新改动；占用一轮 | `verifying` |
| `in_review` | `approve` | 审查人 | 达到审批法定数 | `accepted` |
| `in_review` | `request_changes` | 审查人 | `reviewRound < maxReviewRounds` | `changes_requested` |
| `in_review` | `request_changes` | 审查人 | `reviewRound >= maxReviewRounds` | `arbitrating` |
| `in_review` / `changes_requested` | `dispute` | 作者 | — | `arbitrating` |
| `arbitrating` | 仲裁决定 | 主控 | 见第 4 节 | 见第 4 节 |
| `arbitrating` | `arbitration_overdue` | 内核 | 主控回合结束未处理，第 2 次 | `needs_user` |
| `needs_user` | 用户决定 | 用户 | — | `accepted` / `changes_requested` / `cancelled` |
| — | `submit`（无对应派工单的直接提审） | 成员 | 有候选提交 | `verifying` |
| `working` | `report_done` | 作者 | 派工单未指定审查人 | `accepted` |
| `in_review` | 部分审查人给出结论 | 审查人 | 其余审查人未报告 | `in_review` |
| `accepted` | `merge_conflict` | 内核 | 合入集成分支时冲突 | `changes_requested` |
| 任一非终态 | `cancel` / 作者解雇 / 检查点回退 | 主控 / 内核 | — | `cancelled` |
| `accepted` | 检查点回退（恢复到派工单验收之前） | 内核 | — | `cancelled` |

- 终态：`cancelled`。`accepted` 仅可因合入冲突或检查点回退离开。进入 `accepted` 后由主控 `accept_and_merge` 合入任务集成分支，合入结果记在 deliveries，不再单设状态。
- `reviewRound` 在每次进入 `in_review` 时加 1。`maxReviewRounds` 默认值由 2 调为 3。
- `check_unavailable` 指基线缺少检查脚本、检查超时或环境不可用，沿用现有做法，在提审记录中带上状态后照常送审。
- 所有转换在同一个 `store.tx` 内完成状态写入和对应的看板事件，事件在提交后广播。

## 4. 主控仲裁

`arbitrating` 归主控处理，不再借用面向用户的决定卡（`review_escalation` 闸门的 `decisionOwner: 'lead'` 分支删除）。原有回合中途降级阻断项（`arbitrate_review`）与满轮升级（`review_escalation`）合并为一个工具 `arbitrate`：

| 决定 | 含义 | 下一状态 | 限制 |
|---|---|---|---|
| `accept` | 豁免剩余阻断项，必须写明理由 | `accepted` | — |
| `demote` | 把指定阻断项降为建议，重新判定本轮结论 | 无剩余阻断项且指定审查人均已提交结论时 `accepted`，否则留在 `arbitrating` | — |
| `reopen` | 退回作者再修一轮，上限只增加 1 轮 | `changes_requested` | 每张派工单最多 2 次 |
| `reassign` | 取消本单，改派给另一席位或重试同一席位 | `cancelled` + 新单 `working` | — |
| `escalate` | 交给用户决定 | `needs_user` | — |

- `reopen` 用满 2 次后，只剩 `accept`、`reassign`、`escalate`、`demote`。
- 主控回合结束而派工单仍在 `arbitrating`：第 1 次由内核向主控投递提醒；第 2 次转 `needs_user`。计数存放在派工单上，不使用任务级计数器。
- 每次仲裁写一条带理由的看板事实，供审计和经验沉淀使用。

## 5. 回合结束与状态提醒

回合收口（`finalizeTurnEndAtomic`）只做三件事：持久化回合摘要；按 `stopReason`（`completed` / `interrupted` / `error` / `quota_exhausted`）更新会话与额度状态；计算下列状态提醒。

| 提醒 | 触发条件（只看状态） | 投递对象 |
|---|---|---|
| 成员停下未交付 | 成员回合结束，其名下仍有 `working` / `changes_requested` 的派工单，且本回合没有新的 `submit`、`handoff` 或 `ask_user` | 主控 |
| 仲裁待处理 | 见第 4 节 | 主控，第 2 次转用户 |
| 无人在干活 | 任务为 `active`，没有运行中的回合和排队投递，没有待用户处理的卡片，且存在未终结的派工单或主控未宣告完成 | 主控 |

实现说明（步骤 4）：

- 成员回合彻底失败（`runtime=failed`）时，不论是否有未结派工单都提醒主控：没有任何投递会再唤醒它。成员仍有待取的投递（含命令结果）时不发"停下未交付"提醒，提醒中注明该成员待处理的命令申请数。
- 仲裁超期只统计在派工单进入 `arbitrating` 之后开始、且正常结束（非中断、出错或额度耗尽）的主控回合；主控在回合内仲裁则不计。
- "无人在干活"按未结派工单集合去重，同一组未结工作只提醒一次；`arbitrating` 计入，`needs_user` 不计入（在等用户）。"主控未宣告完成"没有可依据的状态，本次不作为触发条件。
- 成员的命令申请投递给主控时不并入主控正在运行的回合（不 steer），等主控下一回合处理；命令结果仍可并入成员正在运行的回合。
- 启动时把旧双路径遗留的成员提问与额度闸门改归主控并投递给主控，给缺少倒计时的主控提问补上倒计时，并收口已不对应 `needs_user` 的用户决定卡。
- `needs_user` 复用用户侧决定卡（`review_escalation` 闸门），用户可退回（增加 1 轮）、豁免接受或取消。
- 删除防乒乓熔断后，成员之间的消息往来不再有次数上限；这一点按本节决定执行，由"无人在干活"和仲裁上限兜底，残余风险记录在此。

删除：`findUnresolvedToolError` 与 `member_failure` 告警；`stallStage`、`pingpongCount` 及两段式卡住检测；临时只读席位自动解雇（`canAutoDismissEphemeralReadOnly`）；`sandbox-limitation.ts`。检查失败如实报告为失败。

## 6. 编制

- 主控直接招人与解雇，不经过用户审批。删除 `roster_change` 闸门、`revise_roster` 工具，以及 `roster-change.ts`、`roster-change-plan.ts`、`roster-change-apply.ts`、`roster-change-executor.ts`（合计约 1,340 行），换成直接的招聘与解雇操作。
- `staffing_proposal` 不再需要用户批准。仅当额度不足以支撑招聘时，转为用户决定。
- 解雇席位时，其名下非终态派工单转 `cancelled`。待处理的仲裁随之结束。

## 7. 交付检查

`prepare_delivery_check`、`run_review_check`、`run_integration_checks` 及预检合并为一个内核驱动的检查：

- 作者 `submit` 时，内核对候选 SHA 运行任务约定的检查（`set_task_contract.deliveryChecks`），即第 3 节的 `verifying`。
- `accept_and_merge` 时，对集成结果运行同一套检查。
- Agent 不再自行调用检查工具。审查人从提审记录读取检查结果，需要只读查看候选时使用现有只读路径。

保留现有的隔离运行器与超时控制，删除重复的触发入口和结果格式。

## 8. 自主模式收口

`isLeadFullAccess` 目前承担五种职责，重建后分别处理：

| 现有职责 | 位置 | 处理 |
|---|---|---|
| 决策归属：成员提问、额度闸门、审查升级由主控还是用户处理 | `gates.ts`、`assignment-review.ts`、`turn-finalizer.ts` 等 | 删除分支，一律归主控（第 2 节的四个用户时刻除外） |
| 主控提问的超时自动采纳 | `gates.ts` | 无条件启用 |
| 额度耗尽后的自动重试 | `gates.ts` | 无条件启用 |
| 成员实际权限继承（`effectiveSeatPermission`：主控完全放行时，可写成员一并视为完全放行） | `context-helpers.ts`、`approvals.ts` | 取消继承。可写成员默认 `auto_edit`，只读成员仍为 `read_only`，主控权限不再影响成员 |
| 待批命令的批量放行 | `approvals.ts` | 删除，由下文的命令审批规则取代 |

`isLeadFullAccess` 已删除（步骤 3b）。主控自己的权限档位仍由用户设置，只决定主控自己的会话是否跳过确认，不影响成员。招聘时可写成员的权限由内核定为 `auto_edit`，`propose_staffing` 与 `revise_roster` 不再接受 `permission`。

**成员命令审批：沙箱优先，拒绝后可申请**

可写成员一律在后端原生 OS 沙箱内运行（Claude：seatbelt/bubblewrap `--settings`；Codex：`workspace-write` + `on-request`；Antigravity：私有 home 中的 `enableTerminalSandbox` + `proceed-in-sandbox`）。沙箱不可用时会话启动失败，不回退为无沙箱运行；设置中的沙箱开关（原"沙箱兜底"）只作用于主控。成员权限只能是 `auto_edit` 或 `read_only`，不能改为 `ask` 或 `full_access`。

日常命令（测试、类型检查、构建、工作区内读写）在沙箱内直接执行，不到达内核。到达内核的请求即时得出结果，不挂起等待任何人：

| 类别 | 典型来源 | 结果 |
|---|---|---|
| 硬闸门 | `git push`、`rm -rf`、读取钥匙串、数据外发（`curl -d/-F/-T`、`rsync` 到远端、`wget --post`）、`npm publish`、写工作树之外 | 拒绝，不可申请 |
| 联网 | Claude 将联网类命令作为普通 Bash 请求送达；Claude `SandboxNetworkAccess`；Codex 网络权限申请 | 拒绝，可申请 |
| 沙箱逃逸 | Claude `dangerouslyDisableSandbox`；Antigravity `BypassSandbox`；Codex 提权执行 | 拒绝，可申请 |
| 沙箱内仍被送审的命令 | Claude 对 `cd 目录 && <写操作>` 等形态即使在沙箱内也送审；放行后仍在沙箱内执行 | 放行（硬闸门、联网、`git commit` 仍按上面各行处理） |
| 其它需确认命令 | 命中项目脚本预检、席位白名单（`autoApproveCommands`）则放行；否则经 jev 判定 | jev 批准则放行；否则拒绝，可申请 |

现有 `hardGateReason` 中的"网络权限提升"与"沙箱请求联网"两项移出硬闸门，归入"联网"类。成员 `git commit` 仍由策略直接拒绝，交付时由内核代为提交。

**申请渠道**

- 成员通过新工具 `request_command` 申请执行某条被拒命令，参数为命令、所属派工单和理由。工作目录固定为成员自己的工作树，以控制工具 schema 预算。申请后成员回合照常继续，不阻塞等待。
- 只接受一条明确的命令：按 argv 直接执行，不经 shell。拒绝 `;`、`&&`、`|`、重定向、通配符、命令前的环境变量、`bash -c` 一类包装，以及 shell、`env`/`xargs`/`sudo` 等包装与提权程序、`git`（归内核）和带内联代码的解释器（`node -e`、`python -c` 等）。工作树内的脚本文件可以执行。
- 内核为申请附上 jev 评分（三题分数与最低分）作为参考，jev 未启用时注明"无评分"。
- 申请作为普通投递进入主控邮箱，在主控下一回合处理，不打断主控正在进行的回合。同一成员的多条申请合并投递。
- 主控通过新工具 `respond_command`（仅主控可用）批准或拒绝，必须附理由；需要联网时显式传 `network: true`。
- 批准后由内核在该成员的 worktree 中执行一次，运行在内核构建的 OS 沙箱（macOS `sandbox-exec`）里：凭证目录与内核数据不可读，只能写该工作树和一次性临时目录，未授权时断网，环境变量只保留 PATH、HOME、LANG 等最小集合；HOME 为真实家目录，与成员沙箱一致，凭证由同一份拒读清单保护（2026-12-10 起，取代此前的临时 HOME），超时与输出截断沿用检查运行器，输出中形似凭证的内容被隐去。无法强制这些限制的平台直接拒绝执行，不退回宿主 shell。不生成可复用的许可，不修改白名单。
- 申请、主控决定和内核执行前各重验一次：任务未结束且未在回退；申请人在岗、可写且有效权限为 `auto_edit`；工作树写锁未冻结；派工单仍属于该成员且处于 `working` / `changes_requested`；工作树路径未变；命令仍通过上述限制和硬闸门。任一不满足时结果记为"未执行"。
- 执行与该成员的交付提交互斥（同一把席位锁），并登记为任务的工作树操作，归档和清理会等待其结束。同时运行的代执行命令每个任务 1 条、全局 2 条，超出时请主控稍后再批。
- 执行前先持久化认领事件 `command_claim`，结束后写 `command_response`（`completed` / `denied` / `refused` / `unknown`）。重启时有认领而无结果的申请记为 `unknown` 并通知主控和成员，绝不再次执行；已认领的申请不能再次批准。
- 每个成员同时待处理的申请最多 3 条（在写入事务内复核，并发申请也不会超出），申请人离岗或派工单结束后不再计入。硬闸门命令不可申请。
- 申请、认领和结果三类看板事件只对主控和申请人可见（`board_read`），供审计（命令、jev 评分、成员理由、主控决定与理由、退出码）。

**防御性约束（步骤 3 收尾）**

- 内核数据目录中的数据库及其备份、两个私有 CLI home（含复制的登录凭证）、`pids.json` 等列为受保护路径，与固定凭证清单一起对三家沙箱禁读：Claude 写入沙箱 `denyRead` 和 `Read(...)` 拒绝规则，Codex 写入权限档，Antigravity 写入 `read_file` 拒绝规则。数据目录本身不禁读，因为工作树位于其中。
- 只读席位同样禁读上述路径：Claude 只读会话带 `Read(...)` 拒绝规则；Codex 只读会话改用继承内置 `:read-only` 的权限档（实测：拒读夹具路径、禁止写入、工作树可读）。
- 有效权限统一由 `effectiveSeatPermission` 计算：成员只会是 `auto_edit` 或 `read_only`，即使旧数据写的是 `ask` / `full_access`；启动时把不符合规则的成员席位和花名册行改写为有效权限，主控保持用户选择。
- 原生请求分类：Codex 带 `networkApprovalContext` 的请求归"联网"；`auto_edit`（on-request）下的命令审批即沙箱外执行，归"沙箱逃逸"；Claude 的 `WebFetch` / `WebSearch` 归"联网"。无法归类的成员请求一律默认拒绝、可申请。

**沙箱实测（2026-12-09，生产参数，宿主拒绝一切审批请求）**

| 场景 | Claude | Codex | Antigravity |
|---|---|---|---|
| `npm test`、工作区内写文件 | 直接执行，0 条请求 | 同左 | 同左 |
| 写工作区外（家目录） | 拦截 | 拦截 | 拦截 |
| 联网（curl、node https） | 命令作为 Bash 请求送达宿主 | OS 层断网，0 条请求 | OS 层断网，0 条请求 |
| 读 `~/.ssh` | 拦截 | **可读** | 拦截 |

- Claude 沙箱另允许写 `/private/tmp/claude-<uid>`（Claude Code 自身默认）。
- 历史库中 12-05 的 29 条 Claude 人工确认绝大多数带 `dangerouslyDisableSandbox`，属于沙箱逃逸，当时沙箱已生效。
- jev 实测（2026-12-08，335 条接入沙箱前的历史命令，阈值 0.8）：拒绝 62%，npm 测试 / 类型检查 / 构建脚本全部被拒。jev 只能看到命令文本，不适合作为日常命令的放行依据；在沙箱优先的设计下只用于"其它需确认命令"和申请参考分。
- jev 启用开关存于数据库，schema 重置后会丢失（v8 重置后当前为关闭）。v9 升级时须保留该设置，或在首次启动时提示重新启用。

**Codex 凭证可读（独立 P0）**

Codex 的 `workspace-write` 沙箱未限制读取，成员可读 `~/.ssh` 等凭证目录。网络已断，凭证无法直接外传，但内容会进入模型上下文，可能写入看板或发往模型服务商。协议快照（codex-cli 0.174.0）中权限配置支持 `FileSystemAccessMode = "deny"`，需探针确认可用的配置方式后，按 `SANDBOX_DENY_READ` 同一清单禁读。该项与本次重建无依赖，先于步骤 2 单独修复。

## 9. 保留与删除清单

**MCP 工具**

| 处理 | 工具 |
|---|---|
| 新增 | `arbitrate`（第 4 节）、`request_command`（成员）、`respond_command`（主控，第 8 节） |
| 保留 | `board_read`、`board_post`、`assign`、`submit_for_review`、`review_verdict`、`accept_and_merge`、`report_done`、`handoff`、`ask_user`、`dispute`、`dismiss`、`seat_context`、`check_resources`、`switch_model`、`sync_worktree`、`set_task_contract`、`pending_decisions`、`resolve_decision`、`propose_staffing`、`experience_*`、`model_scorecard_get` |
| 合并为 `arbitrate` | `arbitrate_review`、审查升级的 `resolve_decision` 分支 |
| 并入 `arbitrate` 的 `reassign` | `retry_seat` |
| 删除，改由内核驱动 | `prepare_delivery_check`、`run_review_check`、`run_integration_checks` |
| 删除，历史调用为零 | `fork_seat`、`rename_seat`、`rollback_seat`、`request_staff`（步骤 3c 已删，为 `request_command` 腾出成员工具预算）、`resume_collaboration` |
| 删除 | `revise_roster` |

使用次数来源：本机 schema v2–v8 备份库中的回合工具步骤，共约 34 个任务，以本项目自举任务为主。

**不在本次范围内**：经验库、执行记分卡、MCP 传输层、CLI 适配器、worktree 管理、桌面端呈现（随契约变化做必要适配）。

## 10. 不变项

以下沿用 AGENTS.md 红线，重建中不得删除或弱化：崩溃投递恢复（`unknown_outcome`）、合并意图启动对账（`reconcileMergeIntentsOnStartup`）、`ask_user` 超时处理、`pending_worktree_cleanups`、镜像脏代重试、`agy-home` 的 `.migrated` 权限保护、看板追加写不可变触发器。

## 11. 场景回放测试

先于实现写成，在新规格下应先失败。每条走完整的 MCP 工具调用和内核状态转换，不 mock 编排层：

1. 一次通过：派工 → 提交 → 检查通过 → 审查通过 → 合入集成分支。
2. 打回两轮后通过。
3. 满轮进入仲裁，主控 `accept` / `demote` / `reopen` / `reassign` 各一条。
4. `reopen` 用满 2 次后再次满轮，只能在有限选项中收尾。
5. 主控两次未处理仲裁，转 `needs_user`，由用户决定后继续。
6. 检查失败退回作者；检查期间候选变化，本次结果作废。
7. 成员回合出错，停下未交付，提醒投递给主控，主控改派。
8. 额度耗尽，自动重试；无可替换模型时转用户。
9. 合并过程中崩溃，重启后对账恢复。
10. 解雇作者，名下派工单转 `cancelled`，仲裁随之结束。
11. 非法转换（如 `accepted` → `working`）抛错且不写库。
12. 成员命令审批：沙箱内日常命令不产生请求；联网与沙箱逃逸被拒且可申请；主控批准后内核代为执行一次并回传输出；硬闸门不可申请；待处理申请超过 3 条被拒；全程不出现等待用户的批准。
13. 沙箱不可用时成员会话启动失败，不以无沙箱方式运行。
14. Codex 成员在沙箱内读取凭证目录被拦截。

## 12. 实施步骤

开发期间不在运行中的 Tutti 上开发 Tutti 自身。已安装版本固定在 `freeze/pre-plan-c`，重建完成并验证前不执行 `install:mac`。每个 PR 只做一件事，并通过 `npm run verify`。

| 步骤 | 内容 | 完成标准 |
|---|---|---|
| 0 | 冻结已安装版本 | 已完成：tag `freeze/pre-plan-c` |
| 0b | 修复 Codex 凭证可读（第 8 节） | 探针中 Codex 读 `~/.ssh` 被拦截，场景 14 通过 |
| 1 | 确认本规格 | 已完成：见第 13 节 |
| 2 | 场景回放测试 | 第 11 节全部用例在新规格下先失败 |
| 3a | 状态转换收口：转换表位于 `util/assignment-transitions.ts`，由唯一写入口 `WorkflowRepo.updateAssignment` 校验；`maxReviewRounds` 默认 3 | 已完成：场景 1、2、11 通过 |
| 3b | `isLeadFullAccess` 按第 8 节拆分，成员默认 `auto_edit` 且不继承完全放行 | 已完成：原有测试按单一路径改写后通过。遗留：招聘与成员变更的用户审批卡及其服务入口已无 MCP 来源，测试经服务直接触达，步骤 5 删除；共享契约中的 `lead_full_access_handover` 与 `StaffingRow.permission` 留待步骤 8 |
| 3c | 成员命令审批：沙箱必需、联网与逃逸改为可申请、`request_command` / `respond_command` | 已完成：场景 12、13 通过；申请与执行结果以看板事件 `command_request` / `command_response` 留痕，不新增表 |
| 4 | 仲裁与状态提醒（第 4、5 节） | 已完成：场景 3–5、7、10 通过。决定：schema 在本步冻结 `schema-v8.sql` 并升至 v9，后续步骤继续修改同一个未发布的 v9，全计划仍只升一次；`verifying` 留到步骤 6 再加入 |
| 5 | 编制简化（第 6 节） | 相关测试通过，roster-change 四个文件删除 |
| 6 | 交付检查合并（第 7 节） | 场景 1、6 仍通过，三个检查工具删除 |
| 7 | 删除零使用工具与推断逻辑 | `knip` 无新增死代码，提示词与工具 schema 预算只减不增 |
| 8 | 统一升级：契约与 schema（v9）各升一次，冻结 `schema-v8.sql` | 全量 verify 通过，场景测试全绿，人工跑通一个真实任务后再装机 |

## 13. 已定事项

1. 可写成员默认权限为 `auto_edit`，不再继承主控的完全放行，一律在原生沙箱内运行。到达内核的命令按硬闸门 / 联网 / 沙箱逃逸 / 其它分类即时判定，被拒后由成员申请、主控决定、内核代为执行（第 8 节）。
2. `maxReviewRounds` 默认 3，`reopen` 每单上限 2。
3. 多审查人的审批法定数本次不改。
