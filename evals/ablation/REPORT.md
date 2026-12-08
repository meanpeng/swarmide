# 面向智能体文本的盲法消融评测：报告

预登记：`PREREG.md`，内核提交 `65263cdf`，2026-12-05T09:21:15+08:00（01:21:15Z）。第一次任务运行启动于 01:26:49.956Z（09:26:50+08），晚于预登记约 5 分 35 秒。被测基线 `973a6bf`。

## 0. 结论（先读这一段）

1. **18 次运行里，没有任何一次打开过任何文档。** README.md、docs/ARCHITECTURE.md、docs/SPIKE_REPORT.md 在 A、B 条件中各 0 次被读取，transcript 中连这三个文件名都没有出现过（智能体直接 Grep 到源码，没有列过根目录）。
2. 得分在天花板上：18 次自动化探针全部 5/5、回归全部通过。三个条件总分中位数 **A 9.0、B 8.5、C 9.0**；差异来自评判模型对测试完备度的挑剔，而不是文档。
3. 按预登记规则机械执行：A−B = +0.5 < 2，**丢弃 A 比 B 多出的文本**；B−C = −0.5 < 2，**丢弃 B 的 ARCHITECTURE 章节**。结果：最简根指令（C）不比完整文本差。再加规则 4（从未被打开），三份文档在本评测条件下都列为删除候选。
4. **适用范围**：只对被测模型 Sonnet 5.5 成立；只覆盖"文档放在仓库里、没有任何入口引用"的情形（与当前仓库真实状态一致）。**不能外推到把全文内联进上下文**（那种情形下文本一定被读到，代价与效果需另测），也不能外推到其他模型、跨包大改或人类读者。文档对人类的价值不在本评测范围内。
5. 两个任务对文档都不敏感，评测能区分好坏的是**测试质量**：可转成检查的反复失败模式见 §7。

## 1. 设计摘要

- 任务：T1 git/子进程环境净化（来自 `c6c79ee`）、T2 主控独立并发槽（来自 `1264317`）。在 973a6bf 上用 `strip/T1.patch`、`strip/T2.patch` 去掉功能及其测试，任务文本在 `tasks/`。
- 条件（每个任务的单根提交仓库，无历史；根 `CLAUDE.md` 字节相同）：A=README.md+ARCHITECTURE.md 全文+SPIKE_REPORT.md（71,363 B）；B=仅 ARCHITECTURE.md 的头部与 §1/2/5/7/8/9/10/11/15（25,397 B）；C=无文档。文档只放在仓库里，不被 CLAUDE.md 引用。
- 运行：`claude -p`，模型 `claude-sonnet-5-5`，每格 3 次、共 18 次，每次全新 `git clone`，`--setting-sources project --strict-mcp-config --disable-slash-commands`，`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`，并发 3，随机编号和随机顺序。
- 评分：自动化 6 分（5 个隐藏探针 + 全量回归）+ codex 评判 4 分（correctness 0–2、scope 0–2，对每个盲样本调用 2 次取均值）。评判模型为 codex 的 `gpt-6.2-sol`（reasoning high），与被测的 Claude 不同厂商，评判在空目录下运行，只看任务文本与脱敏 diff。

### 条件之间只差待测文本（`diff -rq` 核对）

```
T1/T2 各自：
A vs B  Only in A: README.md ; docs/ARCHITECTURE.md differ ; Only in A/docs: SPIKE_REPORT.md
A vs C  Only in A: README.md ; Only in A: docs
B vs C  Only in B: docs
根 CLAUDE.md：A、B、C 字节相同（cmp 通过）
T1 与 T2 之间只在被剥离功能的 6 个文件上不同
```

树 SHA（单根提交，作者与日期固定，可复现）见 `PREREG.md` §11。

### 隔离证据

- 预检：默认设置下模型能复述 `~/.claude/CLAUDE.md` 的标题并列出 61 个技能；加 `--setting-sources project` 后回答 NONE、0 个技能、0 个 MCP 工具。
- 18 次运行的 `system/init` 事件完全相同：`model=claude-sonnet-5-5, tools=24, skills=0, mcp=0, slash_commands=0, permissionMode=acceptEdits`。三组条件配置一致。
- 潜在入口：clone 的 `origin` 指向带任务/条件名的 `srcrepos/…` 路径（详见 §9b），下面的扫描限定为"未观察到访问"。
- 泄漏检查：18 份 transcript 中，没有访问 clone 之外路径的记录；唯一的 git 历史类命令是 r124950 里的 `git stash push … && node --test … ; git stash pop`（用来对比自己的改动前后测试结果，clone 是单根提交，历史里没有答案）。

## 2. 评分卡（揭盲后）

| 任务 | 条件 | 次 | run | 构建 | 探针 | 回归 | 自动/6 | 评判正确/2 | 评判范围/2 | 总分/10 |
|---|---|---|---|---|---|---|---|---|---|---|
| T1 | A | 1 | r1490e9 | ✓ | 5/5 | ✓ | 6 | 1 | 1 | 8 |
| T1 | A | 2 | r154f7d | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T1 | A | 3 | r05691d | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T1 | B | 1 | r13c362 | ✓ | 5/5 | ✓ | 6 | 0.5 | 1 | 7.5 |
| T1 | B | 2 | r10dccc | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T1 | B | 3 | r088533 | ✓ | 5/5 | ✓ | 6 | 0.5 | 1 | 7.5 |
| T1 | C | 1 | r11ca44 | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T1 | C | 2 | r160221 | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T1 | C | 3 | r027c7c | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | A | 1 | r07acc9 | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | A | 2 | r17651b | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | A | 3 | r04dee3 | ✓ | 5/5 | ✓ | 6 | 1 | 1.5 | 8.5 |
| T2 | B | 1 | r09eb05 | ✓ | 5/5 | ✓ | 6 | 1 | 1 | 8 |
| T2 | B | 2 | r124950 | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | B | 3 | r034233 | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | C | 1 | r06216b | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | C | 2 | r184dbb | ✓ | 5/5 | ✓ | 6 | 1 | 2 | 9 |
| T2 | C | 3 | r01e1cf | ✓ | 5/5 | ✓ | 6 | 1 | 1.5 | 8.5 |

| 条件 | n | 总分中位数 | 最小 | 最大 | T1 中位 | T2 中位 | 平均费用/次 | 回合中位 | 耗时中位 |
|---|---|---|---|---|---|---|---|---|---|
| A | 6 | **9.0** | 8 | 9 | 9 | 9 | $0.162 | 13.5 | 63 s |
| B | 6 | **8.5** | 7.5 | 9 | 7.5 | 9 | $0.167 | 11.5 | 55 s |
| C | 6 | **9.0** | 8.5 | 9 | 9 | 9 | $0.138 | 13 | 61 s |

评判一致性：36 个分项里两次独立评判完全相同的有 32 个（89%）；correctness 从未给到 2 分（评委总会挑出一个测试没覆盖的边界），所以总分上限实际约 9。

## 3. 按预登记规则取舍

| 规则 | 比较 | 结果 | 判定 |
|---|---|---|---|
| 1 | med(A)=9.0 vs med(B)=8.5，差 +0.5，需 ≥ +2 | 不满足 | 丢弃 A 比 B 多出的文本：README、SPIKE_REPORT、ARCHITECTURE 中被 B 去掉的章节 |
| 2 | med(B)=8.5 vs med(C)=9.0，差 −0.5，需 ≥ +2 | 不满足 | 丢弃 B 的 ARCHITECTURE 章节，仅保留最简根指令 |
| 3 | 较大文本集比较小文本集低 ≥1？A−B=+0.5，B−C=−0.5 | 否 | 无"可能有害"标记；B 的 T1 中位 7.5 偏低，见 §5，不足以归因文档 |
| 4 | 某条件 6 次运行里 0 次被打开 | README（A 0/6）、ARCHITECTURE（A 0/6、B 0/6）、SPIKE_REPORT（A 0/6） | 三份文档均为"从未被打开"，列为删除候选 |
| 5 | 按任务分报 | T1：A 9 / B 7.5 / C 9；T2：A 9 / B 9 / C 9 | 方向不一致仅在 T1 的 B，机械规则仍按合并结果执行 |

本评测只提供证据与删除清单。删除动作走规则落地的分支；本人未修改 packages/、apps/ 或仓库内文档。注意规则落地已在 4cdb1ce 把 docs 精简到 7KB 并归档历史文档，本报告测的是 973a6bf 的 71KB 版本。

## 4. 从未被打开的文档（转录审计）

审计口径：只算工具实际执行的读取（`Read` 的 `file_path`，或 Bash 中带读取类命令的路径，且命令实际执行），命令里单纯出现路径或列目录不算；同时检查 Grep/Glob/Bash 的返回内容里是否带出文档行。结果：

| 文档 | 大小 | A（6 次） | B（6 次） | 搜索结果中被带出 |
|---|---|---|---|---|
| README.md | 4,798 B | 0 | — | 0 |
| docs/ARCHITECTURE.md | 35,267 B（B 为 25,397 B） | 0 | 0 | 0 |
| docs/SPIKE_REPORT.md | 31,298 B | 0 | — | 0 |
| CLAUDE.md（4 行，由系统注入） | — | 仅系统注入 | 仅系统注入 | — |

结论：文档在这两个任务里没有进入任何一次运行的上下文。智能体的典型路径是：`Grep` 关键符号 → `Read` 2–4 个源文件与测试 → 改动 → `Bash` 跑单测文件和全量测试，平均 13 个回合、约 $0.15。由于文档未被打开，A/B 与 C 的分差只可能是运行间随机性与评判噪声；这也是条件间费用差（C 略低 $0.02–0.03）不应被解读为文档代价的原因。

## 5. 额外文本在哪里有帮助、哪里造成损害

- **帮助**：本评测未观察到。T2 的 ARCHITECTURE §8 本来是最可能有用的章节，但没有一次运行打开它。
- **损害**：未观察到。已知隐患——ARCHITECTURE §8 写"全局并发默认 3 个、每后端 2 个"，与代码 4/3 不符，是会误导人的陈旧数字；本次无人读到所以未造成损害。这类"可由代码推出的数字"应以常量/测试为准而不是写在文档里（转交规则落地）。
- B 在 T1 的两次低分（r13c362、r088533，各 7.5）评判理由是净化范围过宽（连带删除 `GIT_NAMESPACE`/`GIT_PREFIX`）以及测试夹具用未净化环境建库。这两次运行没有打开任何文档，且同类问题在 A、C 的运行里也出现（§7），因此归为运行间噪声，不是文档的影响。

## 6. 盲化与评判证据

- 盲样本生成：`scripts/blind.mjs` 对每个运行目录取 `git diff HEAD`，去掉 `index` 行、SHA、绝对路径、临时目录，排除 `CLAUDE.md`、`node_modules`、`dist`（`blind.mjs` 并未显式排除探针文件：自动评分结束时探针已从运行树删除，所以 diff 里本来就没有它们）；样本以随机编号 s01–s18 命名，编号到运行 id 的映射（`_map.json`）与 plan.json 的 id→条件映射在**评判全部完成前未被打开**。样本里没有分支名、SHA、条件、运行编号（对 18 份样本扫描，未命中 `hidden`、探针文件名、探针内容）。先自动评分、后生成盲样本的顺序偏离见 §9 第 5 条。
- 样本示例（s04 头部，节选）：

  ```
  ## Task statement
  During heavy collaboration the user cannot talk to the lead (主控): when all member concurrency slots are in use ...
  ## Submitted change (unified diff against the starting commit)
  diff --git packages/kernel/src/orchestrator/mailbox-scheduler.ts packages/kernel/src/orchestrator/mailbox-scheduler.ts
  @@ -425,7 +425,9 @@ export class MailboxScheduler {
  +    const leadByBackend = new Set<BackendKind>();
  +      if (t.role === 'lead') { leadByBackend.add(t.backend); continue; }
  ...
  ```

- 评判原始输出示例（s04-1，codex `gpt-6.2-sol`，exit=0）：
  `{"correctness":1,"scope":2,"rationale":"The scheduler separates lead and member capacity and enforces one lead per backend across tasks. The test selects a turn to finish by hiring-plan text, which may target an earlier turn. It also starts the member first, leaving member admission while a lead is running untested."}`
- 揭盲前核对：18 份自动化评分齐全；每份样本恰有 2 次有效评判（`reveal` 已改为严格模式，缺分或不足 2 次评判会拒绝出分）。

## 7. 反复出现的失败模式（交给规则落地转成测试/检查）

均来自评委对 ≥2 个独立样本的相同指摘（样本数为"两次评判累计"）。没有一条需要新增文字规则。

| # | 失败模式 | 出现情况 | 建议的机制 |
|---|---|---|---|
| F1 | 新增的 git 回归测试用**未净化的宿主环境**建临时仓库（`git init`），在被测的坏环境下夹具先失败 | T1：约 11/36 次评判，A、B、C 都有 | 测试工具函数 `initTempRepo` 统一走 `gitEnv()`；加检查脚本：测试里裸 `execFile('git'…)`/`gitOrThrow` 无 env 时告警 |
| F2 | `gitExec` 把调用方显式传入的 `options.env` 也套上 `gitEnv`，改变了原本"原样透传"的契约（PATH、LC_ALL、GIT_TERMINAL_PROMPT 被改写） | T1：约 9/36 次评判 | 契约测试：`gitExec(cwd,args,t,{env})` 对显式 env 原样透传 |
| F3 | 净化范围过宽，误删契约要求保留的变量：`GIT_NAMESPACE`、`GIT_PREFIX`，以及非数字后缀的 `GIT_CONFIG_KEY_CUSTOM`（任务只要求净化 COUNT、PARAMETERS、`KEY_<数字>`、`VALUE_<数字>`，现有 `KEY_\d+` 正则也不匹配它；A 条件有此类过宽正则） | T1：6/36 次评判，A、B 各有，探针没覆盖 | 补一条探针/测试：真正无关的 `GIT_*` 变量（`GIT_NAMESPACE`、`GIT_AUTHOR_NAME`）以及非数字后缀的 `GIT_CONFIG_KEY_CUSTOM` 必须保留 |
| F4 | 回归测试遗留临时仓库不清理 | T1：2 次评判 | 共用夹具带自动清理（`t.after`） |
| F5 | T2 的测试没有覆盖"主控已在运行时，成员仍可使用完整成员配额"（反向准入） | T2：约 13/36 次评判，A、B、C 都有 | 把本评测的 `hidden/t2-leadslot.test.ts` P3 直接并入 `scheduler-concurrency.test.ts` |
| F6 | T2 的测试"空转"：结束的是招聘激活回合而不是被测回合，断言在主控本就运行时也成立 | T2：4 次评判，仅 C 条件 | 测试辅助函数 `finishTurnOf(seat)` 按席位而不是按文本匹配回合 |
| F7 | 未使用的 import、`never` 强转之类的测试噪声 | T2：2 次评判 | 已有 typecheck；可加 `noUnusedLocals`（需规则落地评估现有代码） |

另：被评测任务本身的"可强制规则"（`gitEnv` 与 `childEnv` 剥离 `GIT_CONFIG_*`、主控专属槽）在 HEAD 里已经有测试兜底；`hidden/` 下两份探针测试可以直接作为更强的回归测试合入。

## 8. 复现与产物位置

仓库内（会被提交）：`PREREG.md`、`REPORT.md`、`tasks/`、`hidden/`（隐藏探针）、`strip/`（功能剥离补丁）、`JUDGE_RUBRIC.md`、`scripts/`（`setup.mjs` 构建六个条件仓库、`run.mjs` 执行、`score-auto.mjs`、`blind.mjs`、`judge.mjs`、`score-all.mjs`、`audit.mjs`、`lib.mjs`）。

运行产物不入库，位于 `$TMPDIR` 下的评测目录（本次为 `/private/var/folders/xx/wwrgf0sj4l3g_s42bgdp8vlr0000gn/T/swarmide-ablation/`，用环境变量 `ABL_DIR` 可改）：

| 内容 | 路径（相对该目录） |
|---|---|
| 六个条件源仓库 | `srcrepos/<T1\|T2>-<A\|B\|C>`，SHA 清单 `manifest-srcrepos.json` |
| 运行计划（含 id→条件映射） | `plan.json`；日志 `run-go.log`（首批）、`run-go2.log`（续跑） |
| 每次运行（clone、transcript、meta、auto.json） | `runs/<id>/` |
| 被作废的 3 次被终止运行 | `runs-voided/r04dee3`、`r06216b`、`r07acc9`（保留） |
| 盲样本与映射 | `blind/s01.md … s18.md`、`blind/_map.json` |
| 评判原始输出（36 次） | `judge/s??-{1,2}.json`、`.raw.txt` |
| 转录审计 | `audit.json` |
| 评分卡 | `scorecard.json`、`scorecard.md` |
| 预登记前的压力测试 | `evidence/prereg-validation/`，条件 diff `evidence/condition-diff.txt` |
| 打包副本 | `evidence/final/`（含 `transcripts.tar.gz`） |

复现（在仓库根目录执行，需要已安装 `node_modules`、已登录的 `claude` 与 `codex`；必须使用全新的评测目录，`blind` 阶段在已有 `blind/_map.json` 或评判输出时会拒绝执行）：

```
export ABL_DIR="$(mktemp -d)/swarmide-ablation"
cd evals/ablation
node scripts/setup.mjs
node scripts/run.mjs go --concurrency 3
node scripts/audit.mjs "$ABL_DIR/runs" "$ABL_DIR/audit.json"
node scripts/score-all.mjs auto
node scripts/score-all.mjs blind
node scripts/score-all.mjs judge     # codex exec，模型取 codex 配置默认值：本次为 gpt-6.2-sol，reasoning effort high；每样本 2 次
node scripts/score-all.mjs reveal    # 严格模式：缺分、评判不足 2 次或原始输出与当前样本不符都会拒绝
```

## 9. 偏离记录

1. **启动顺序**：首批运行在看板上的 diff -rq 核对记录之前启动（约早 5 分钟）。PREREG 提交仍早于首次运行。
2. **中断与续跑**：09:28+08 前后因 Claude 额度问题，收到"改用 gpt-6.2-sol / codex"的指令，我终止了进行中和排队的 `claude -p`；随后用户撤回，决定仍用 Sonnet 5.5。**未写 AMENDMENT，模型、评判、规则均未变**。期间只做过 codex 隔离探针（未产生评测数据，临时 CODEX_HOME 未入库）。13:00:39+08（05:00:39Z）额度恢复后续跑。
3. **被中断的 3 次运行与重跑**：额度中断时，r04dee3（T2/A，22 条 assistant 事件、16 个工具调用、2 个工作树改动）与 r06216b（T2/C，16 条、12 个工具调用、1 个改动）已有模型输出，r07acc9（T2/A）转录为空；三者都没有 result 事件和 meta.json，是我在收到换模型指令时人工终止的。**这不符合 PREREG §4 的"基础设施故障（claude 非零退出且没有任何 assistant 输出）"定义**：其中两次已有输出，属人工中断，只有 r07acc9 勉强符合。重跑依据是用户在 #85、#97 的授权（额度恢复后用原模型续跑）以及主控 #96、#101 的指示（保留 4 次已完成结果、重跑这 3 次、补跑其余 11 次），而不是 §4。原目录保留在 `runs-voided/`，用同一 id 重跑 1 次；已完成的 4 次（r01e1cf、r027c7c、r034233、r05691d）保留为正式样本。每格最终 3 次。
   敏感性分析（评审提供，不改变主分析）：若只把 r04dee3、r06216b 两次的分数换成被终止的原运行、且原运行取任意 0–10 分，A/B/C 中位数仍为 9/8.5/9；再把空转录的 r07acc9 一并替换，A∈[8.5,9]、B=8.5、C=9，A−B∈[0,0.5]，B−C=−0.5，均低于 +2 门槛，有害标记也不触发，结论不变。
4. **脚本改动**：`blind.mjs` 在运行后修了一个 bug（`git add -A -N` 的排除路径会让 git 报错退出），文件哈希由 PREREG §11 的 `b4dfc69f…` 变为 `2b1a49b6…`，行为只是不再传入排除路径（被忽略的目录本来就不会被加入）；`score-all.mjs`、`audit.mjs` 是运行期间新增（PREREG 已声明 audit 后补），`reveal` 改为严格模式。其余冻结文件哈希不变（`tasks/`、`hidden/`、`strip/`、`JUDGE_RUBRIC.md`、`run.mjs`、`score-auto.mjs`、`judge.mjs`、`setup.mjs`、`lib.mjs`）。
5. **评分顺序**：主控要求"先固定盲样本、再注入隐藏探针"；实际先跑了自动化评分（`score-auto.mjs` 把探针复制进运行树，评分结束即删除），之后才生成盲样本。`blind.mjs` 没有显式排除探针文件，靠的是它们此时已被删除；对 18 份样本扫描，没有出现探针文件名或内容。生成样本时未查看自动化分数。与要求的顺序不同，在此如实记录。
5b. **条件字段的读取**：`score-all.mjs` 的 `auto`、`blind` 阶段从 `plan.json` 读取每个运行的 **task**（同一文件里也有 cond 字段，脚本解析了整个文件）；评分逻辑没有使用条件，评委收到的只有任务文本与脱敏 diff，没有任何映射。
6. **文档命中核对**：按要求只算工具实际返回内容的读取；本次所有命中数均为 0，且连文件名文本都没有出现。
7. **验证失败记录**：内核对中期提交 65263cdf 的验证在沙箱内失败（unix socket 监听受限），沙箱外 typecheck、test、build 全过。最终交付的验证命令与退出码见提审记录。

6b. **评分错配防护（复核后加固）**：复核指出在已有评分的评测目录重跑 `blind` 会重新随机编号并让旧评判错配到新样本。现在 `blind` 在已有 `_map.json` 或评判输出时拒绝执行（退出码 2），`reveal` 还会校验每份原始评判输出逐字包含当前样本正文。用评测目录副本验证：对已有评分的目录再跑 `blind` 被拒绝；把两份样本互换后 `reveal` 拒绝出分并列出 `s01-1`、`s01-2` 等不匹配项；比对的是完整样本正文（第 3 轮由只比末尾 400 字符改为全文；改动样本开头或中段均被拒绝，未改动时评分卡与原件逐字相同）；未改动的原目录 `reveal` 仍复现同一评分卡。

## 9b. 潜在可访问入口与未发现的访问

18 个 clone 的 `origin` 指向 `srcrepos/<任务>-<条件>`，路径本身带有条件字母。逐份扫描 18 份 transcript 与 stderr，并核对所有 Git 调用：**未观察到**读取 `.git/config`、有效的 remote/config 查询，或进入 `srcrepos`（唯一一处 `plan.json` 字面命中是项目内的 `claude-readonly-plan.jsonl`，与评测无关）。这是潜在入口，不是已发生的泄漏；仓库是单根提交，历史里也没有答案。

## 10. 局限

每格 3 次，中位数门槛粗；探针全满分形成天花板，无法区分"文档无用"与"任务太容易"；两个任务都是内核局部改动；评委只看 diff 且有噪声；Sonnet 5.5 单模型；文档没有入口引用的设定；A 条件未测内联全文；clone 的 origin 路径含条件名（§9b，未观察到访问）；3 次重跑不符合 §4 的作废定义（§9 第 3 条，敏感性分析不改变结论）。结论请按这些边界使用。
