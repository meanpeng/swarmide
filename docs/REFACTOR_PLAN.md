# SwarmIDE 架构重构与演进路线图（P0 / P0.5 / P1 / P2）

本文档记录经用户确认的全局架构演进目标，以及已全部完成并验收落地的 P0 / P0.5 / P1 / P2 演进成果。

## 一、三大目标与已拍板的架构原则

1. **降低代码复杂度与耦合性**：拆解巨型服务与上帝门面，建立清晰单向分层边界；
2. **提升整体架构效率**：消除事件/RPC 刷新风暴、SQLite N+1、同步阻塞，同时把 **Agent 上下文带宽与交互回合效率** 作为第一类效率指标；
3. **建立明确架构指引与机械防线**：初期开发保持零历史包袱，禁止在核心运行路径滞留 `ALTER TABLE` / 兼容双轨代码，必要迁移走外部一次性脚本。

**已确认的关键取舍（无须重复征询）**：
- **数据策略**：1.0 前破坏性 schema 变更直接升级 `SCHEMA_VERSION` 重置核心库，高价值资产（工作区经验、常驻成员、人才实测与画像）由 `scripts/migrate/` 外部脚本一次性迁移，历史任务与看板不留在核心兼容路径。
- **Markdown 镜像**：SQLite 为唯一事实源，`roster.md` 与经验 Markdown 仅做单向导出；读 RPC 严禁隐式写库或解析磁盘回填。
- **机械守卫策略**：轻量零噪音路线（`AGENTS.md` + 架构边界/0 循环/禁同步 Git/禁兼容回流测试 + 600 行体量棘轮 + `knip` + 提示词/工具 Schema 预算守卫），暂不引入全套格式化 Lint（避免多成员并行大面积 diff 冲突）。
- **明确不照搬的反例**：不引入 Effect 全家桶、全量 Event Sourcing 重放、ORM、装饰器 DI 容器、客户端 IndexedDB 同步库，也不为风格把现有 `useSyncExternalStore` 强迁 Zustand 或迁移 `electron-vite`。

---

## 二、已完成基线：P0 + P0.5

- **P0-K1（护栏与 Schema v3 清零）**：`AGENTS.md` / `CLAUDE.md` / 刷新 `docs/ARCHITECTURE.md`；消除全部 4 处静态循环依赖；`architecture-boundaries.test.ts`（`oxc-parser` AST）；`scripts/check-size.mjs` + `scripts/size-baseline.json`；`knip` 接入 `verify`；Schema v3 收敛入 `schema.sql`，清零启动 `ALTER TABLE`/回填/brainstorm/`board_seq_floor`/`legacy_source_key`/`draft_field_record`/`orchestrator.ts` 与 `roster.md` 双读；交付 `scripts/migrate/v2-to-v3.mjs`。
- **P0-K2（内核崩溃一致性与热路径效率）**：`tx()` 异步防线；`merge_intents` 持久化意图 + 私有暂存引用隔离 + 单事务收尾 + 启动对账；回合收尾单事务；四阶段优雅关停；落库工具步骤 `input`/`output` 4 KiB 截断封顶（治本 71 MB 膨胀）；`task/list` 批量聚合 + `idx_board_events_gates` 局部索引；`drainQueue` 单航班合批 + 候选查询；消除 `execFileSync('git')`；补齐 `git/revert` 指纹、`checkpoint/rollback` 状态令牌与终端 `offset` 游标契约。
- **P0-D1 / P0-D2（桌面端止血与安全契约接入）**：`refreshTaskList` 150ms 单航班合批与代际保护；`loadTaskBundle`/`seatAssignments`/`DiffView git/status` 代际防覆盖；`SearchModal` 跨 200 条按 `board/page` 分页定位；消除 `store → components` 反向依赖与桌面边界测试；接入文件撤回指纹校验、检查点状态令牌校验与终端 `offset` 游标去重。
- **P0.5（Agent 通信与 MCP 上下文瘦身 + 审查申诉闭环）**：`assign`/`resolve_decision`/`set_task_contract`/`pending_decisions`/`check_resources` 精简回执；`board_read` 去双份与去噪；提审内联验证摘要与待裁决内联阻断/选项消灭多余往返；按读写角色裁剪工具 Schema 并压缩去重（三类角色常驻总字符净降 **39%–54%**，受 `prompt-tool-budget.test.ts` 保护）；`review_verdict` 真实可触发场景阻断标准 + `dispute` 稳定阻断 ID 申诉闭环。

**遗留的 9 个超 600 行棘轮基线文件已全部压回 ≤600 行**（`scripts/size-baseline.json` `files` 已归零为 `{}`）。

---

## 三、已完成里程碑：P1（结构拆分与传输层现代化）

- **P1-1（传输层注册表 + Schema-first）**：在 `@swarmide/kernel` 引入 Zod v4（零污染 `@swarmide/shared`），同步 `scripts/install-mac.mjs` 打包清单与 `dist-imports.test.ts` 裸导入白名单守卫；建立声明式 MCP 工具注册表与 JSON Schema 规整器（6 类角色常驻预算守卫字节只降不升、递归清洗可选 `null`、统一 DB-backed 权限声明）；全量 RPC 按领域注册同步 `safeParse` 边界校验（保持 `task/get` 首段同步采样 `asOfEventSeq` 与嵌套 `interface` 防漂移断言），拆除 `coordinator.ts` 40-case MCP switch 与纯转发方法。
- **P1-2（巨型服务拆解 + 拆除 `Store` 反射门面 + 拆 `context.ts`）**：`roster-service` (1924→162)、`session-pool` (988→312)、`talent/service` (890→65)、`assignment-flow` (800→531)、`experience/service` (786→286)、`worktree/manager` (672→555)、`mailbox-scheduler` (629→512) 全部拆薄至 ≤600 行；拆除 `db/store.ts` `bindDelegates` 运行期反射拍平，全仓（含桌面集成测试）改写为显式具名 repo 调用并新增禁止 service 直写 SQL 与 `experience/`、`talent/` 反向依赖 `orchestrator/` 守卫。
- **P1-3（适配器能力化 + `DisposableStore`）**：将 `quota`、`slash commands`、`sandbox` 偏好、配置指纹与回合指标能力吸收进 `KernelAdapter`，将仅内核使用的 `EngineAdapter` 迁出 `@swarmide/shared`，清零编排层 `instanceof` 与具体适配器引用并加边界测试守卫；落地 `util/disposable.ts` 统一管理会话、适配器与终端资源释放。
- **P1-4（内核窄增量投影 + 桌面端 `SwarmStore` 切片化与视图收口）**：
  - 内核新增权威 `GateView` / `SeatSessionHint` 与 4 个整值替换窄增量事件（`taskSummary/updated`、`seatAssignments/updated`、`idleRoster/updated`、`gate/updated`），落地微任务合批 `ProjectionPublisher`（32 空闲成员 + 万条历史下静默进度由 369 次读取压至 13 次读取且零空闲名单扫描）；
  - 桌面端将 `SwarmStore.ts` (1457→143) 拆分为领域 slices + `sync/` + `actions/`，清理 3 个无引用依赖（`@tiptap/extension-mention`、`react-markdown`、`remark-gfm`），将 16 个视图文件（39 命令 + 3 事件）全部收口至 `useSwarmControllers()` 并加上禁直调底层 RPC 边界守卫，删除 `taskState.ts` 双份门禁分类与 `20×200` 历史回扫。

---

## 四、已完成里程碑：P2（领域模型根治与长视图演进）

- **P2-1 + P2-2（合并 Schema v4：稳定 `member_id` + 独立 `gates` 投影表 + 不可变看板日志）**：
  - 引入工作区 `members` 表与 `seats.member_id` / `workspace_experiences.member_id`，彻底删除 `roster_origin_seat_id`、`siblingCopiesOf`、`isSameGeneration` 与 `experience/seat-migration.ts` 改名经验搬运代码；
  - 建立独立 `gates` 表由 `GateRepo` 统一维护门禁状态，非门禁事件状态回归各自领域表读取叠加，删除 `BoardQueueRepo.updateEventPayload` 并以 SQLite 触发器 `trg_board_events_immutable` 机械封死对 `board_events` 的任何 `UPDATE`；
  - 交付离线迁移脚本 `scripts/migrate/v3-to-v4.mjs`（附冻结 `scripts/migrate/schema-v3.sql` 与完备夹具回归测试），保持核心运行时零历史兼容。
- **P2-3（Turn / Item 统一生命周期 + `TimelineView` 注册表与长列表虚拟化）**：
  - `TurnStream` 统一分配确定性 `itemId` 并通过 `turn/item`（`started → delta → completed`）与 `flushedItemIds` 驱动端到端流同步，彻底删除 `segmentSeqs` 与桌面端 `consumeFlushedProse` 字符串前缀去重补丁，并封闭异步检查点收尾窗口的迟到更新竞态；
  - `TimelineView.tsx` (861→≤500) 拆出按事件 `kind` 声明式渲染注册表与零依赖阈值自适应长列表虚拟化（>300 行启用、统一渲染骨架保障跨阈值编辑草稿零丢失、展开分组头锚定与 `TurnMinimap` 跨窗口导航；200 / 2,000 / 10,000 条实测挂载行数分别为 200 / 18 / 18 行）。
- **P2-4（测试按领域重组 + Fake Adapter 场景 DSL）**：
  - 桌面端 6 个历史波次测试文件与内核 6 个历史波次测试文件全部按领域收敛重组，测试总用例数严格只增不减；
  - 交付 `packages/kernel/test/helpers/scenario-dsl.ts` 轻量场景夹具 DSL。
- **顺带自举修复**：修复 `run_review_check` 异步等待防轮询空转提示（零常驻预算增量）、沙箱依赖语义子集复用与 `node-pty` 限制识别、提示词防双份静默播报，并在收尾清单加入「广进严出」三类筛分与 Harness 自举复盘。
