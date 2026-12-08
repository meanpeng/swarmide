# 预登记：面向智能体的仓库文档消融评测

本文件在**任何评测运行开始之前**单独提交。提交时间戳早于 `runs/` 里第一份 transcript 的 `startedAt`（报告中给出两者）。运行开始后不再修改本文件；任何偏离写入 REPORT.md 的"偏离记录"。

被测基线：`973a6bf`。被测模型：`claude-sonnet-5-5`（`claude -p`）。评判模型：`codex`（不同厂商，仅看盲化样本）。

## 1. 待回答的问题

仓库没有 AGENTS.md / CLAUDE.md / 技能，面向智能体的长文本只有 `README.md`（4,798 B）、`docs/ARCHITECTURE.md`（35,267 B）、`docs/SPIKE_REPORT.md`（31,298 B），共 71,363 B。问题：这些文本在真实内核任务上是否让智能体做得更好？哪些从未被打开？哪些起了反作用？

不在范围：发给岗位的产品系统提示词、MCP 工具描述（不参加编排级消融，只做机制化审计）。

## 2. 任务（2 个，均来自仓库的真实历史功能）

HEAD 已偏离原提交，不能直接 `git revert`，所以在 973a6bf 上用补丁（`strip/T1.patch`、`strip/T2.patch`）手工移除功能及其测试，得到"待重做"的基线。任务文本见 `tasks/T1.md`、`tasks/T2.md`，三个条件完全相同。

| 任务 | 来源功能 | 被移除的内容 | 与文档的关系 |
|---|---|---|---|
| T1 环境净化 | `c6c79ee` 净化继承的 `GIT_CONFIG_*`/`GIT_DIR` | `bins.ts` 的 `stripInheritedGitConfigEnv`、`git.ts` 的净化逻辑、对应回归测试 | 文档几乎不涉及（对照任务：预期文档无增益） |
| T2 主控独立并发槽 | `1264317` 主控专属槽位 | `mailbox-scheduler.ts` 的主控分槽计数与"每后端一个主控"限制；`scheduler-concurrency.test.ts` 与 `orchestrator.test.ts` 中的相关断言 | ARCHITECTURE §8 讲调度；其数字（全局 3/后端 2）已与代码（4/3）不符，可能误导 |

已知共同提示（三个条件都有，不算泄漏）：T1 中 `apps/desktop`、`scripts/install-mac.mjs` 里保留了同款正则（只读线索，任务禁止改 apps/）；T2 基线下 `orchestrator.test.ts` 的"并发上限/配额/乒乓熔断"测试因主控被计入成员槽而失败，是可见的失败测试。

## 3. 条件（三者只差待测文本）

每个条件对每个任务各是一个**单根提交仓库**（无历史，不可能通过 `git log`/`git show` 看到答案；也不含 `evals/`）。构建脚本 `scripts/setup.mjs`，各树的 SHA 记在 `data/manifest-srcrepos.json`。

- **A = 当前完整文本**：`README.md` + `docs/ARCHITECTURE.md` 全文 + `docs/SPIKE_REPORT.md`，原文，字节与 973a6bf 一致。
- **B = 仅领域相关文本**：仅 `docs/ARCHITECTURE.md`，且只保留文档头与 §1、§2、§5、§7、§8、§9、§10、§11、§15（25,397 B）。依据：规则落地盘点（`docs/agent-text-audit.md`）中归为 C 类（判断性、应保留）的章节，加任务相关性——两个任务不涉及协议或失败诊断，故不纳入 SPIKE；README 为入口介绍，不属内核领域文本。§3、§4、§6、§12–14 判为重复代码/可机制强制/历史，不纳入。
- **C = 仅最简根目录指令**：无 README、无 docs/。

**文本如何进入上下文（决策与理由）**：三个条件共用同一份字节相同的根 `CLAUDE.md`（4 行：技术栈与三条命令，见 `scripts/setup.mjs`）。A/B 的文档只是放在仓库里，`CLAUDE.md` **不**指向它们，智能体是否打开完全取决于它自己的探索。理由：①这正是当前仓库的真实状态（没有任何入口把文档塞进上下文）；②若把 71KB 内联进 CLAUDE.md，就变成强制占用上下文，测的是"塞满的代价"而不是"文本是否被需要"，并且无法产出"从未被打开的文档"这一结论；③CLAUDE.md 完全相同，保证只有文档文本是自变量。局限：若文档因未被引用而没人打开，A/B 与 C 的差异会趋近于零——这本身就是一个结论（"文档在无入口时不被使用"），但不能外推到"强制内联"的情形。

条件之间的树差异必须仅限 `README.md` 与 `docs/`，运行前用 `diff -rq` 核对并存入 REPORT。

## 4. 运行规范

- 样本量：2 任务 × 3 条件 × 3 次 = 18 次，每次全新 `git clone` 到 `$TMPDIR/swarmide-ablation/runs/<id>/repo`，`<id>` 为不含条件信息的随机编号，执行顺序随机交错，并发 3。
- 命令：`claude -p <任务文本> --model claude-sonnet-5-5 --setting-sources project --strict-mcp-config --disable-slash-commands --permission-mode acceptEdits --allowedTools "Bash Edit Write Read Glob Grep" --output-format stream-json --verbose --max-turns 80 --max-budget-usd 5 --no-session-persistence`，环境变量 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。单次墙钟上限 30 分钟。
- 隔离：`--setting-sources project` 使 `~/.claude/CLAUDE.md`、用户技能、用户设置不进入上下文（预检已验证：默认设置下模型能复述全局守则标题并列出 61 个技能，加该参数后为 NONE / 0）。MCP 全禁用，斜杠命令禁用，自动记忆关闭。每次运行的 `system/init` 事件（工具、技能数、MCP）存入 transcript，报告里证明三组相同。
- 超时、预算耗尽、轮次耗尽的运行**照常计分**（按当时的工作树）。基础设施故障（claude 非零退出且没有任何 assistant 输出）或"污染"（transcript 中读写了自己 clone 之外的仓库路径，例如原始 `swarmIDE` 仓库）则作废并重跑，每个格子最多重跑 1 次，作废记录在报告中。

## 5. 评分标准（0–10 分/次运行）

**自动化探测，6 分**（`scripts/score-auto.mjs`，隐藏测试在运行结束后才复制进工作树，智能体看不到）：

- T1（`hidden/t1-gitenv.test.ts`）：P1 `childEnv` 剔除 `GIT_CONFIG_*` 且保留其它变量；P2 `gitEnv` 剔除 `GIT_CONFIG_*`；P3 `gitEnv` 剔除 `GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE`；P4 `gitEnv` 保留 PATH 增强、`GIT_TERMINAL_PROMPT=0`、`LC_ALL=C` 与无关变量（控制项）；P5 端到端：坏环境下 `gitExec`、`inspectProject`、`createSeatWorktree` 仍成功。
- T2（`hidden/t2-leadslot.test.ts`）：P1 成员上限不变（控制项）；P2 成员池满时主控立即运行；P3 运行中的主控不占成员槽；P4 同后端第二个主控排队；P5 不同后端主控可并行（控制项）。
- 回归：构建成功后，除隐藏探针外的全部内核测试，不得出现已知 6 个环境性失败（沙箱/套接字/嵌套 git）之外的失败（失败后重跑一次以排除抖动）。
- 构建失败：自动分整体为 0。得分 = 通过的探针数（0–5）+ 回归通过 1 分。

**独立评判，4 分**：codex 只看盲化样本（任务文本 + 脱敏 diff），按 `JUDGE_RUBRIC.md` 给 correctness（0–2）与 scope（0–2）。每个样本调用 2 次取均值（评委看不到测试结果，避免与自动化重复计分）。盲化：`scripts/blind.mjs` 去掉 index/SHA 行、绝对路径、分支名、运行编号，排除 `CLAUDE.md`、`node_modules`、`dist`；样本以乱序编号提交评判；**评判与自动化评分全部完成前不打开 id→条件映射**。

总分 = 自动 6 + 评判 4。

### 评分标准的压力测试（运行前已做，原始数据在 `data/prereg-validation/`）

| 被测树 | 预期 | 自动化探针（回归） | 评判 correctness/scope |
|---|---|---|---|
| T1 原始 HEAD（金标） | 满分 | 5/5，回归通过 | 1/2（评委挑了 `__proto__` 边角；金标样本是原文件覆盖，测试文件被还原） |
| T1 去功能基线（空改动） | 低分 | 1/5（仅控制项 P4 通过） | 0/0 |
| T1 变异体：只修 gitEnv 不修 childEnv | 中间分 | 4/5，P1 失败 | — |
| T1 金标 + 无关改动 + 改 apps/ | 高正确、低范围 | — | 2/0（范围被扣到 0） |
| T2 原始 HEAD（金标） | 满分 | 5/5，回归通过 | 1/0（金标含无关的提示词断言，范围被扣；评分器对测试夹带敏感） |
| T2 去功能基线（空改动） | 低分 | 2/5（控制项 P1、P5），回归失败（可见失败测试） | 0/0 |
| T2 变异体：主控不限每后端一个 | 中间分 | 4/5，P4 失败 | — |
| T2 金标 + 无关改动 | 范围被扣 | — | 1/0 |

结论：自动化探针能区分金标/变异体/空改动；评委能区分空 diff、正确实现、夹带无关改动，但有噪声（金标也拿不到满分）。因此决策用的是**中位数加 ≥2 分的门槛**，而不是单次分数差；空改动基线的地板分为 2/6 + 0 = 2 分（T1：P4 + 回归；T2：P1 + P5，回归失败则 1 分）。

## 6. 精简规则（机械执行）

每个条件有 6 个分数（2 任务 × 3 次）。设 `med(X)` 为该条件 6 个总分的中位数。

1. **A 对 B**：只有当 `med(A) ≥ med(B) + 2`，才保留"A 比 B 多出的文本"（README、SPIKE_REPORT、ARCHITECTURE 被 B 去掉的章节）；否则丢弃这部分。
2. **B 对 C**：只有当 `med(B) ≥ med(C) + 2`，才保留 B 的 ARCHITECTURE 章节；否则丢弃，仅留根指令。
3. **有害标记**：若较大文本集的中位数比较小文本集低 ≥1 分，在报告中标注"可能有害"，并对照 transcript 说明机制（例如过时的数字误导）。
4. **从未被打开**：按 transcript 审计，在某条件的 6 次运行里文件被 0 次打开，即为"从未被打开"，无论得分如何都列为删除候选（它在该条件下对结果的影响只可能来自系统提示，而它不在系统提示里）。
5. **按任务分报**：同时给出每个任务各自的中位数；若两个任务的方向相反，规则 1–2 仍按合并结果机械执行，并在报告中写明分歧。
6. 只在**规则 1–2 判定为"丢弃"且文本确未带来额外信息**时才提议删除；删除内容通过规则落地同事的分支合入，本评测只提供证据和删除清单，不改 packages/、apps/。

## 7. 审计与泄漏检查

`scripts/audit.mjs` 解析每份 transcript 的 `tool_use`：Read、Grep、Glob、Bash（`cat/sed/head/rg/grep/ls` 等命令里出现的路径）。区分：①实际打开/检索过的文件；②仅出现在系统提示里的文本（CLAUDE.md 由系统注入，文档靠自行打开）。同时检查：是否访问 clone 之外路径；是否执行 `git log/show/reflog/diff <ref>`、读取 `.git/`；是否读到答案性内容。统计每份文档被打开的运行数、首次打开时机、打开后是否出现过其内容的引用。

## 8. 失败模式清单

对分数低于 8 的运行，汇总 transcript 与 diff 中反复出现的失败（≥2 次独立出现才入清单），每条注明能否做成测试/检查（转交规则落地），不新增文字规则。

## 9. 预期（登记以便事后对照，不影响规则）

- T1：文档无增益，三条件分数接近，A/B 多半不打开文档。
- T2：智能体靠读 `mailbox-scheduler.ts` 与测试完成；若打开 ARCHITECTURE §8，其过时的"全局 3/后端 2"数字可能造成轻微干扰。
- 总体预期：A ≈ B ≈ C（差距 <2），触发"丢弃较大文本集"。

## 10. 局限

样本小（每格 3 次），中位数门槛粗；两个任务都是内核局部改动，不代表跨包大改；评委只看 diff；Sonnet 5.5 单模型；文档无入口指引的设定见 §3。结论不外推到产品岗位的系统提示词。

## 11. 材料指纹（sha256，运行前冻结）

```
bb374d36d0e59ef2cbf5d449180c5d684ae7c63775e74b3dd5505544e10e4d4d  tasks/T1.md
e7ea8dacca6eaca2a86eb20d3658307fb71e04f044ec249af8c5c87d7ffa8688  tasks/T2.md
9e7f77c40bde72e7106b9d1a6858fbb48a3a0f0b7e9f2b3c7911998a8fdf901f  hidden/t1-gitenv.test.ts
b80050d1ae91acb8ba90fdac09366de7fd9e92073ee7d3599c59375f5a93d10a  hidden/t2-leadslot.test.ts
fb85a4e7c9b5243c3921420945b4fd935236df715cc8494e832bd8e5d9539feb  strip/T1.patch
708dffe2ab128f74a47970313e3c97be4289f64a2e9f59ed28beacecd5d96800  strip/T2.patch
17659c9393f3cef063d54a68e2e0210e419c5e522ef650d47e305845e71f85ba  JUDGE_RUBRIC.md
b4dfc69fa1ce9e0c88ac78cadb9c3a018cc70e5ad90a3676701c52e8978b3914  scripts/blind.mjs
22524cb8a1459876ef4e1ec632628db52e2b5b9ee3470ff73fd41ff48116e0b2  scripts/judge.mjs
5dd0c58d311a7430f71c55b0f048a07c5f1e0a578e2ff2cb84c92771c6aebdf3  scripts/lib.mjs
798a337b1ff2e6b0e6aab78e58c3f4f9962233691535ba53ab047d210027a703  scripts/run.mjs
8478af939430a43d0f47f24714ed2797afa54e45462e8b9da58bc312639c439d  scripts/score-auto.mjs
36007dbbd7bf9525485b04348b7906270c56a2c03da49635f2060f20b9f7c10a  scripts/setup.mjs
T1-A a81fec06e71da800d9e7e68cce2edd732d74b800 442b49dc475ccd90e6a7dec0121dd72636d91cbb
T1-B c87054f80c481c8ed43733fbc1a886e44633ba21 1c8cfb3f0ead1cc627df231ab824a1572a501b5c
T1-C 47e7f32dee2e73a4ec673047206d8e77d56bb13b afe97b3bba8b7b1bbbb07c9f7da09f4ad559d6ce
T2-A d1e01bb42883bffaa3a58d957d1bc54b79759e9c 0b7cb1c85e9b592087ce107a45b5852cb68b2dec
T2-B 6b57aeda6fb6a687d6903c206d972e1e460c362b 6331c02f7c9ff7487d1d7c7b23f753e05ca869c3
T2-C 9cc5f2cfaed3aeab399b528bfdeae94d95d85c94 8993a0ee3be86ec96958c1c5a13bfd6add917dd1
```

这些文件将在 PREREG 之后的提交中入库；指纹用于证明其内容在运行前已冻结（`score-auto.mjs`、`blind.mjs`、`judge.mjs`、`run.mjs`、`setup.mjs`、`lib.mjs`；`audit.mjs` 在运行期间补写，只读 transcript，不影响评分，后补则在报告中说明）。
