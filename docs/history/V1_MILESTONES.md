# V1 里程碑与早期验收记录

来源为 `973a6bf` 版架构的 §13。表中的岗位分工和验收状态反映 V1 开发阶段。

## 13. 里程碑（S0 之后）

| 阶段 | 内容 | 退出条件 | 主要负责 |
|---|---|---|---|
| M1 单聊闭环 | 内核骨架（SQLite、RPC、进程管理）、Claude 适配器 + 回放测试；Electron 壳与三栏、流式渲染、审批卡、右栏指标 | 能日常单聊与编程；重启后 resume；指标口径符合原设计 §10 | kernel-eng / ui-eng 并行 |
| M2 三引擎与额度 | Codex、agy 适配器；模型档位切换；原生压缩；额度监视与 `quota_blocked` | 三家都能单聊；人为制造额度耗尽时清晰报错、不回退 | kernel-eng / ui-eng |
| M3 职位与协作 | swarm-mcp、邮箱调度、`@` 双模路由、招聘卡、人才库与 `roster.md` 同步、停滞与防乒乓 | 截图里那句编排指令端到端跑通；双任务同名职位隔离测试通过 | 全员 |
| M4 工作树与审查门 | 外置工作树、内核代提交、`cp -c`、串行集成、审查状态机、合入门禁 | 两个写岗并行、交叉审查后由用户一键合入；主分支前移场景通过 | kernel-eng / qa-verifier |
| M5 收尾与韧性 | 崩溃恢复、孤儿进程清扫、实测记录写回、x64 打包 | 杀内核或 UI 后可恢复；全部回放测试通过 | 全员 |

### 实现进展与验收证据

- M1–M2 已接入三家 CLI 和会话、审批、额度界面。早期协议实测见 [S0 报告](./SPIKE_REPORT.md)。近期桌面改动有[会话流程回归测试](../../apps/desktop/src/renderer/components/V13SessionFlowRefinement.test.tsx)和[消息展示测试](../../apps/desktop/src/renderer/components/PlainMessageText.test.tsx)。
- M3–M4 已实现招聘审批、职位路由、交叉审查和合入门禁。[编排测试](../../packages/kernel/test/orchestrator.test.ts)覆盖协作内核，[工作树集成测试](../../packages/kernel/test/worktree.test.ts)使用真实 Git 仓库覆盖自动提交、冲突回派、目标分支前移后的重新集成和清理。
- M5 已提供本地验证与安装入口，见 [README 快速启动](../../README.md#快速启动)。强制退出后的恢复与 x64 打包仍以对应的实测记录为验收依据。

原里程碑计划中，reviewer-gpt 在每个里程碑合入前做只读代码审查；qa-verifier 负责终端与端到端实测。
