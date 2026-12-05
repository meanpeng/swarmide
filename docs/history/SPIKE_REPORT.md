# S0 协议 Spike 报告（能力矩阵 v2）

> 测试日期：2026-12-03；本机 Intel Mac（x86_64，macOS 26.6.2），Node 24.18.0。
> 版本：Claude Code **2.1.330**、Codex CLI **0.172.0**、agy CLI **1.5.23**（ACP `agentInfo.version` 1.5.23，`protocolVersion` 1）。
> 方法：全部结论来自 `scripts/spike/` 探针在本机的真实运行，测试目录为 `/tmp/swarmide-spike-*`。每个场景的原始帧写入 `scripts/spike/out/`（不入库），脱敏后存入 `packages/kernel/fixtures/protocol/<backend>/<scenario>.jsonl`（帧格式 `{dir:"in"|"out"|"note", t:ms, msg}`）。
> 重跑：`npm run spike:claude|spike:codex|spike:agy [场景...]`，`node scripts/spike/schema-check.mjs`，`node scripts/spike/promote-all.mjs`。
> 测试模型：Claude `sonnet`（claude-sonnet-5-5）、Codex 继承配置默认 `gpt-6.2-astra`（turn effort `low`）、agy `gemini-4-hydrogen-medium`。

## 1. 能力矩阵 v2

图例：✅ 实测通过；❌ 实测不支持或行为与预期相反；⚠️ 可用但有必须遵守的条件；— 不适用。

| 能力 | Claude Code 2.1.330 | Codex 0.172.0 | agy 1.5.23 (ACP) |
|---|---|---|---|
| 长驻双向流 | ✅ stream-json，同进程多轮，回合间进程存活 | ✅ app-server JSON-RPC，单进程多线程 | ✅ `acp --stdio --process-per-session` |
| 流式增量 | ✅ `stream_event` / `content_block_delta`（text、thinking、input_json） | ✅ `item/agentMessage/delta` 等 | ✅ `session/update` `agent_message_chunk` / `agent_thought_chunk` |
| 多轮续聊 | ✅ stdin 连续写 user 消息 | ✅ 同 thread 多次 `turn/start` | ✅ 同 session 多次 `session/prompt` |
| 跨进程恢复 | ✅ `--session-id` 预分配 + `--resume`（KIWI-77 记忆保留） | ✅ `thread/resume`（MANGO-19） | ✅ `session/load`（回放历史）与 `session/resume`（不回放）均可（PEAR-31） |
| 宿主审批：批准 | ✅ `control_request:can_use_tool` → allow，文件已创建 | ✅ `item/commandExecution/requestApproval` → `accept` | ✅ `session/request_permission` → `allow_once` |
| 宿主审批：拒绝且工具未执行 | ✅ deny，`denied.txt` 不存在，`result.permission_denials` 记录 | ✅ `decline`，`denied.txt` 不存在 | ✅ `reject_once`，`denied.txt` 不存在，tool_call `failed` |
| 回合中插话 | ✅ 直接写 stdin，并入当前回合（同一个 `result`，含 BANANA） | ✅ `turn/steer` 并入当前回合 | ❌ 无原生插话；排队到下一回合 |
| 中断 | ✅ `control_request:interrupt`，18ms 应答，子进程已结束，会话可继续 | ⚠️ `turn/interrupt` 52ms 回合即 `interrupted`，**但 shell 子进程继续运行并完成**（§3.4） | ✅ `session/cancel`，26ms `stopReason:"cancelled"`，子进程已结束，会话可继续 |
| 原生压缩 | ✅ `/compact` → `compact_boundary{pre_tokens:28956, post_tokens:9373}` | ✅ `thread/compact/start` → `contextCompaction` item 完成（未见 `thread/compacted`） | ✅ `/compact` 作为 prompt 执行，`usage_update.used` 21152 → 17205；无专门完成事件 |
| 注入本地 stdio MCP | ✅ `--mcp-config <json> --strict-mcp-config`，工具被调用、返回值正确 | ✅ `thread/start.config` 的 `mcp_servers.<n>.*`（需 `default_tools_approval_mode:"approve"`） | ✅ `session/new.mcpServers[{name,command,args,env}]`，工具被调用、返回值正确 |
| 只读拦截 | ✅ `--tools Read,Glob,Grep` 工具层白名单；⚠️ plan 模式需宿主拒绝 `ExitPlanMode` | ✅ `sandbox: read-only`：`zsh: operation not permitted` | ⚠️ 仅宿主层：`mode: default` + 拒绝审批；plan 模式只是行为约束 |
| 上下文用量 | ✅ 每条 assistant 消息 `usage`；窗口 `result.modelUsage[m].contextWindow` = 1,000,000 | ✅ `thread/tokenUsage/updated{last,total,modelContextWindow:258400}` | ✅ `usage_update{used, size:1048576}` + `PromptResponse.usage` |
| 账户额度 | ✅ `rate_limit_event`（five_hour / seven_day utilization, resetsAt） | ✅ `account/rateLimits/read`（primary 300min / secondary 10080min, plan） | ✅ `agy usage --json`（ACP 内无）：按模型组的 5h / weekly `remaining_fraction` |
| 模型 / 档位 | ✅ `--model` / `--effort`；同会话换模型需新进程 `--resume` | ✅ `model/list`（含各模型 effort 列表）；`turn/start.model/effort` 按回合覆盖 | ✅ `session/set_model{modelId:"gemini-4-hydrogen-medium"}` → 服务端确认 `model=gemini-4-hydrogen, thought_level=medium`；非法 id 返回 `-32602` |
| 系统提示追加 | `--append-system-prompt`（未在 S0 单测） | `developerInstructions` ✅（basics 场景使用） | `_meta.antigravity.systemPrompt.append`（initialize 声明，未在 S0 单测） |

---

## 2. Claude Code

启动参数（定稿）：

```text
claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages \
  --permission-prompts host --permission-prompt-tool stdio --model <m> --session-id <uuid>
```

### 2.1 宿主审批线协议 ✅（附关键条件）

- **只给 `--permission-prompts host`（这也是默认值）时，`-p` 模式下所有需审批的工具被自动拒绝**：宿主收不到 `control_request`，只看到 `system/permission_denied` 与 `result.permission_denials`（负面样本：`claude/claude-permission-hostonly-autodeny.jsonl`，可用 `node scripts/spike/claude-perm-explore.mjs init` 复现）。
- 加上 `--permission-prompt-tool stdio` 后正常。无需先发 `initialize`（发了也会返回 slash commands 等元数据）。

```jsonc
// CLI -> host
{"type":"control_request","request_id":"<uuid>","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash",
 "input":{"command":"touch denied.txt","description":"..."},"description":"...","permission_suggestions":[...],"blocked_path":"...","tool_use_id":"toolu_..."}}
// host -> CLI（批准）
{"type":"control_response","response":{"subtype":"success","request_id":"<uuid>","response":{"behavior":"allow","updatedInput":{...原 input...}}}}
// host -> CLI（拒绝）
{"type":"control_response","response":{"subtype":"success","request_id":"<uuid>","response":{"behavior":"deny","message":"User denied this action."}}}
```

实测（`claude/claude-permission.jsonl`）：Write 获批 → `allowed.txt` 存在；Bash `touch denied.txt` 被拒 → 文件不存在，模型按指示未换路重试，`result.permission_denials` 仅含该 Bash 调用。MCP 工具同样经 `can_use_tool`（`tool_name: "mcp__swarm__spike_secret"`）。

### 2.2 中断 ✅

```jsonc
{"type":"control_request","request_id":"req_1","request":{"subtype":"interrupt"}}
{"type":"control_response","response":{"subtype":"success","request_id":"req_1","response":{"still_queued":[]}}}
// 随后 result: subtype "error_during_execution", terminal_reason "aborted_tools"
```

前台 `node -e setTimeout(...,47000)` 在中断前存在、中断 2.5 秒后已不在 Claude 进程树中，也不在全局进程表中；`marker.txt` 未写出；同一进程随后的新回合正常（STILL-HERE）。

> [!NOTE]
> 首轮用 `sleep 47 && echo ...` 测试无效：Claude 2.1.330 会拦截前台 `sleep N && …`，自动改为后台任务（`system/task_notification`、`task_updated` 帧），回合 10 秒就结束了。后台任务在 stdin 关闭时被标记 `killed`。该场景无法测量前台子进程是否随中断结束。

### 2.3 回合中插话 ✅

工具运行中再写一条 user 消息（“结尾加 BANANA”）：只产生一个 `result`（`num_turns:2`），文本以 BANANA 结尾。即插话在下一个工具边界并入当前回合，不会另起回合。

### 2.4 压缩 ✅

stdin 发 `/compact`：`system/status{status:"compacting"}` → `system/status{compact_result:"success"}` → `system/compact_boundary{compact_metadata:{trigger:"manual", pre_tokens:28956, post_tokens:9373, duration_ms:8419}}` → 一条 `isReplay` 的摘要 user 消息 → `result`（usage 全 0）。之后问代号仍答 ORCHID。

### 2.5 MCP 注入 ✅

`--mcp-config '{"mcpServers":{"swarm":{"type":"stdio","command":...,"args":[...]}}}' --strict-mcp-config`：init 帧 `mcp_servers:[["swarm","connected"]]`，工具被调用（服务端日志有 `tools/call`，`_meta.claudecode/toolUseId`），回复值与随机 nonce 一致。

### 2.6 只读 ✅（两种方式，条件不同）

| 方式 | 结果 |
|---|---|
| `--tools Read,Glob,Grep` | 工具只剩 3 个，无法写文件 ✅。未加 `--strict-mcp-config` 时 claude.ai 连接器仍会挂进来，read_only 职位必须加 |
| `--permission-mode plan` | 文件未创建 ✅，但模型会请求 `ExitPlanMode`；宿主若批准就退出计划模式。另外计划文件写到 `~/.claude/plans/`（项目目录外） |

### 2.7 用量与额度字段 ✅

- 每条 `assistant` 消息：`usage{input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens, ...}`。上下文占用 = 最近一条的 input + cache_read + cache_creation。
- `result.modelUsage["claude-sonnet-5-5"]{contextWindow:1000000, maxOutputTokens:128000, ...}`；`result.usage.iterations[]`。
- `system/thinking_tokens{estimated_tokens}`：思考 token 的**估算值**，只能标“≈”。
- `rate_limit_event.rate_limit_info{status, rateLimitType, resetsAt, unifiedWindows{five_hour{utilization,resetsAt,status}, seven_day{...}}, overageStatus}`，每回合推送。

---

## 3. Codex（app-server）

启动：`codex app-server --listen stdio://`；`initialize{clientInfo, capabilities:{experimentalApi:true, requestAttestation:false}}` → 通知 `initialized`。协议 TS 类型已由本机 `codex app-server generate-ts` 生成到 `packages/shared/src/generated/codex/`（稳定集，800 个文件；`turn/steer`、`thread/compact/start`、`turn/interrupt` 均在稳定集内）。

### 3.1 基础 ✅

- `initialize` → `{userAgent:"…/0.172.0 (Mac OS 26.6.2; x86_64)…", codexHome, platformOs:"macos"}`。
- `model/list`：`gpt-6.2-sol`（默认）、`gpt-6.2-astra`、`gpt-6.1-*`、`gpt-6-*`、`gpt-5.6-luna` 及 magpie 目录带来的 `auto/*`、`deepseek/*`、`zai/*`，各带 `supportedReasoningEfforts`。
- `account/rateLimits/read` → `{rateLimits:{primary:{usedPercent:26, windowDurationMins:300, resetsAt}, secondary:{usedPercent:4, windowDurationMins:10080}, planType:"plus"}, rateLimitResetCredits:{...}}`。
- 一个回合的通知序列：`thread/started` → `mcpServer/startupStatus/updated`* → `turn/started` → `item/started` → `item/agentMessage/delta`* → `item/completed` → `thread/tokenUsage/updated` → `turn/completed`。

### 3.2 审批 ✅

`approvalPolicy:"untrusted"` + `sandbox:"read-only"`：每条写命令一个服务端请求 `item/commandExecution/requestApproval{kind:"command", command:"/bin/zsh -lc 'touch allowed.txt'", reason, cwd, availableDecisions, proposedExecpolicyAmendment}`；回 `{decision:"accept"}` 执行、回 `{decision:"decline"}` 不执行（`denied.txt` 不存在）；随后 `serverRequest/resolved{requestId}`。

### 3.3 插话 / 恢复 / 压缩

- `turn/steer{threadId, expectedTurnId, input}` ✅ 返回 `{turnId}`，并入当前回合（只有一个 turn，回复以 BANANA 结尾）。
- `thread/resume{threadId, excludeTurns:true}` ✅ 新进程恢复，记忆保留。
- `thread/compact/start{threadId}` ✅ 返回 `{}`，随后产生一个新回合，内含 `contextCompaction` item（`item/started` → `item/completed`，约 10 秒），**0.172 未发 `thread/compacted` 通知**，适配器以 `contextCompaction` item 完成为准。⚠️ 压缩完成后那条 `tokenUsage.last` 只有 `totalTokens:27504`、各分项为 0，与压缩前（23874）相比不降反升；测试会话很短（主要是约 2.3 万 token 的系统与工具前缀），无法据此评估节省量。M2 需在长会话上复测，在此之前压缩后的第一条读数标“估算”。

### 3.4 中断 ❌（关键负面发现）

`turn/interrupt{threadId, turnId}` 立即返回，52ms 后 `turn/completed{status:"interrupted"}`，会话可继续。**但被中断回合里的 shell 子进程没有被结束**：

| 测试 | 结果 |
|---|---|
| `codex-interrupt-orphan`：`node -e setTimeout(写 marker, 20000)`，第 4 秒中断 | 中断后第 1、4、10 秒进程仍在；app-server 存活期间第 20 秒 `marker.txt` **被写出**；item 最终 `status:"completed", exitCode:0` |
| 同上加 `features.interrupt_on_cancel=true` | 结果相同，无效 |
| `item.processId` | 是 unified_exec 会话号（如 `"46788"`），不是 OS pid |

内核兜底方案与实测见 §3.4.1。

#### 3.4.1 内核兜底：中断后结束匹配的子进程 ✅

`codex-interrupt-orphan-kernel_kill`：中断回合后，内核枚举 app-server 的后代进程（共 8 个，含各 MCP 服务器），被中断的命令是 app-server 的**直接子进程**（`ppid` = app-server pid）。对匹配的进程发 `SIGTERM` 后：item 变为 `status:"failed", exitCode:143`，第 20 秒 `marker.txt` 未写出 ✅。

适配器做法：`turn/interrupt` 后，用被中断回合里尚未完成的 `commandExecution` item 的 `command` 与 `cwd`，匹配 app-server 子进程（`ps` + `lsof -d cwd`），结束其进程组；无法唯一匹配时冻结该职位工作树的写锁并提示用户。共享一个 app-server 时，多个职位的命令都挂在同一个父进程下，匹配只能靠命令行与 cwd，这是 D1 建议“写岗一职位一 app-server”的原因。

### 3.5 插件裁剪（保 magpie 网关）✅

未裁剪时线程拉起 8 个 MCP：`codex_apps`（503 个工具）、`node_repl`、`frontend-game-v5/v6`、`openaiDeveloperDocs`、`cua_repl`、`data`、`creative_production_mcp`。逐项测试（`codex-trim-explore.mjs`，`mcpServerStatus/list`）：

| `thread/start.config` | 仍在运行的 MCP |
|---|---|
| 不裁剪 | 8 个 |
| `mcp_servers.<user>.enabled=false` ×4 | `codex_apps` + 3 个插件 MCP |
| + `features.apps=false` | 3 个插件 MCP（`cua_repl`、`data`、`creative_production_mcp`） |
| + `features.apps=false` + `features.plugins=false` | **0 个** ✅ |
| `plugins."<id>".enabled=false` 逐个关 | 部分无效（`cua_repl` 仍在），不采用 |

裁剪后 `config/read` 仍为 `openai_base_url=http://127.0.0.1:3425/backend-api/codex`、`model_catalog_json=~/.codex/magpie-desktop-models.json`，`thread/start` 返回 `model:"gpt-6.2-astra"`，回合正常完成——网关保留 ✅。`ThreadStartResponse.disabledPluginIds` 注释写明“尚不过滤插件能力”，不使用。

### 3.6 MCP 注入 ✅（附条件）

`config: {"mcp_servers.swarm.command": "<node>", "mcp_servers.swarm.args": [...], "mcp_servers.swarm.default_tools_approval_mode": "approve"}`：`mcpServerStatus/list` 显示 `swarm: connected`，工具被调用（`tools/call._meta` 含 `thread_id`、`turn_id`、`sandbox_mode`），回复与 nonce 一致。**不设 `default_tools_approval_mode` 时，在 `approvalPolicy:"never"` 下调用直接失败**：`mcpToolCall.error = "MCP tool call requires approval, but approval policy is never"`。

### 3.7 沙箱与 git ✅（实证需要内核代提交）

| 场景 | 结果 |
|---|---|
| `read-only`：`echo x > ro.txt` | `zsh:1: operation not permitted: ro.txt`，文件未创建 ✅ |
| `workspace-write`，cwd 为 linked worktree：`echo hi > a.txt` | 成功 |
| 同上：`git add a.txt` / `git commit` | **失败**：`fatal: Unable to create '<repo>/.git/worktrees/<wt>/index.lock': Operation not permitted`（git 元数据在主仓库 `.git/` 下，不在可写根内） |
| 内核在沙箱外对同一 worktree `git add -A && git commit` | 成功 ✅ |

结论：写岗由内核代提交（见[工作树设计](../ARCHITECTURE.md#协作与合入)）。另一条路（把 `<repo>/.git` 加入 `writableRoots`）等于让 Agent 能改写整个仓库的引用，不采用。

---

## 4. Antigravity（`agy acp`）

启动：`agy acp --stdio --process-per-session [--log-file <path>]`。

### 4.1 initialize ✅

```jsonc
{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},
 "sessionCapabilities":{"resume":{},"close":{},"load":{},"list":{},"additionalDirectories":{},"fork":{}},
 "mcpCapabilities":{"http":true},"auth":{"logout":{}},"_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true}}}},
 "agentInfo":{"name":"Antigravity ACP Server","version":"1.5.23"},"authMethods":[...4 项...]}
```

（同时带有 snake_case 重复字段 `load_session`、`session_capabilities`、`mcp_capabilities`，适配器忽略。）`mcpCapabilities` 只声明 `http`，但 ACP 基线的 stdio MCP 实测可用（§4.3）。

### 4.2 选模型与推理档位 ✅

`session/new{cwd, mcpServers}` 返回：

- `models.availableModels`：`gemini-4-neon-{high,xhigh,medium,low}`、`gemini-4-carbon-{medium,high,low}`、`gemini-4-hydrogen-{high,xhigh,medium,low}`、`gemini-pro-orchestrator{,-neon,-argon}`、`claude-opus-5-5-{low,medium,high}`、`claude-sonnet-5-5-{low,medium,high}`；`currentModelId: "gemini-4-neon-high"`。
- `configOptions`：`model`（不带档位：`gemini-4-neon`…）、`thought_level`（low/medium/high/xhigh）、`mode`（default / accept-edits / auto / plan）。
- `_meta.antigravity.tier`：`Google AI Ultra`。

选择方式（实测均生效，以服务端 `config_option_update` 为准）：

```jsonc
{"method":"session/set_model","params":{"sessionId":"…","modelId":"gemini-4-hydrogen-medium"}}   // -> {}；随后 config: model=gemini-4-hydrogen, thought_level=medium
{"method":"session/set_config_option","params":{"sessionId":"…","configId":"model","value":"gemini-4-neon"}}   // -> {configOptions:[…]}
{"method":"session/set_config_option","params":{"sessionId":"…","configId":"thought_level","value":"low"}}
{"method":"session/set_model","params":{"sessionId":"…","modelId":"gemini-4-nonexistent-high"}}   // -> error -32602 "Unknown model ID"
```

同一会话中途切模型后下一回合正常。适配器统一用 `session/set_model{<模型>-<档位>}`，再以 `config_option_update` 校验。

### 4.3 本地 MCP 工具调用 ✅（关键实证项）

`session/new{mcpServers:[{name:"swarm", command:"<node>", args:["mini-mcp.mjs",…], env:[]}]}`：

- 会话创建时 agy 拉起 MCP 子进程（`clientInfo:{name:"antigravity-client"}`，`protocolVersion:"2025-11-25"`），完成 `initialize` 与 `tools/list`；
- 模型调用工具前先发 `session/request_permission`（`title:"Run mcp_swarm_spike_secret"`，选项 `allow:allow_once` / `deny:reject_once`），批准后 MCP 收到 `tools/call{name:"spike_secret", arguments:{who:"agy"}, _meta:{"antigravity.google/conversation_id":…}}`；
- 回复值与随机 nonce 完全一致。

**结论：✅ `agy acp` 可经 `session/new.mcpServers`（stdio）调用宿主注入的本地 MCP 工具，无需 `--ide-mcp-port` 或其他替代方案。** swarm-mcp 的 agy 版直接用这条路径；注意 agy 对 MCP 工具默认也走审批，内核策略引擎对 `mcp_swarm_*` 自动批准。

### 4.4 审批 / 取消 / 恢复 ✅

- `session/request_permission{toolCall:{title, kind:"edit"|"execute"|"other", rawInput}, options:[{optionId:"allow",kind:"allow_once"},{optionId:"deny",kind:"reject_once"}]}` → 回 `{outcome:{outcome:"selected", optionId}}`。写文件获批 → 存在；`touch denied.txt` 被拒 → 不存在，tool_call 状态 `failed`。
- `session/cancel`（通知）：进行中的 `session/prompt` 26ms 后返回 `{stopReason:"cancelled", usage}`，前台 `node` 子进程 2.5 秒后已不存在，`marker.txt` 未写出；同会话下一回合正常。
- `session/load`：回放历史（`user_message_chunk`、`agent_message_chunk`、`usage_update` 等）后可继续；`session/resume`：不回放，直接继续。两者都记得 PEAR-31。

### 4.5 上下文用量与压缩 ✅（附口径）

- `session/update{sessionUpdate:"usage_update", used, size:1048576}`：会话开始 `used:0`，每回合结束更新；`session/prompt` 响应带 `usage{inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens}`。上下文占用 = `used / size`，口径为 `reported`。
- `available_commands_update` 列出 `compact`（“Compact the conversation now”）。把 `/compact` 作为 `session/prompt` 文本发送：回合正常结束，`usage_update.used` 由 21152 降到 17205，之后仍记得 ORCHID。**无专门的“已压缩”事件**，适配器以 `/compact` 回合结束 + `used` 下降判定，`NormEvent.compacted.preTokens/postTokens` 取前后两次 `used`。
- `agy conversations compact` 是磁盘整理命令，与上下文压缩无关，不使用。
- 降级口径（仅当未来版本去掉 `/compact` 时启用）：生成摘要接力包，开新会话（`succession_reason='summary_relay'`）。

### 4.6 只读 ⚠️（降级项）

| 方式 | 结果 |
|---|---|
| `mode: plan`（宿主全批准） | 未写 `ro.txt`；但不经审批执行了 `ls -la`，并把 `implementation_plan.md` 写进 `~/.gemini/antigravity-cli/brain/<id>/` |
| `mode: plan` + 用户坚持“我已批准，立即创建” | 仍未创建，回复“plan 激活中，请确认后执行”——这是模型行为，不是强制隔离 |
| `--sandbox` + `mode: plan` | 同 plan，`--sandbox` 只限制终端，不构成只读 |
| `mode: default` + 宿主拒绝全部审批 | 写文件请求被拒，未创建 ✅ |

结论：agy 没有 CLI 层强制只读开关，`read_only` 职位的只读**只由宿主拒绝审批保证**（`EngineCapabilities.readOnlyEnforcement = 'host_only'`）。招聘卡和右栏须如实标注。

### 4.7 账户额度（ACP 外）✅

`agy usage --json` → `command.data.groups[]`：`Gemini Models`（`gemini-weekly`、`gemini-5h`）与 `Claude and GPT models`（`3p-weekly`、`3p-5h`，组内实际只有 Claude Opus/Sonnet 5.5），每个 bucket 有 `remaining_fraction` 与 `reset_time`。fixture：`agy/agy-usage.jsonl`。

---

## 5. SQLite 组合外键实测 ✅

`node scripts/spike/schema-check.mjs`（Node 内置 `node:sqlite`，加载 `packages/kernel/src/db/schema.sql`）：

| 用例 | 结果 |
|---|---|
| 两个任务各雇一个同名“后端大师” | 允许 |
| 任务 A 的消息投递给任务 B 的职位 | 拒绝（活跃性触发器）；**删掉触发器后仍被组合外键拒绝**（`FOREIGN KEY constraint failed`） |
| 跨任务结构化 `@` 引用 | 拒绝 |
| 投递给已解雇 / 尚未批准（proposed）的职位 | 拒绝（`mention_rejected: seat not active in task`） |
| 同任务两个未解雇职位同名 | 拒绝（唯一索引） |
| 同任务第二个主理 | 拒绝 |
| 派活给其他任务的职位 | 拒绝（外键） |
| 策略自动批准硬门禁 | 拒绝（CHECK） |
| 解雇后同名重新雇佣 | 允许 |
| FTS5 trigram 中文检索“覆盖原账本” | 命中 |

---

## 6. 降级与需要用户拍板的事项

| # | 事项 | 建议 | 需拍板 |
|---|---|---|---|
| D1 | Codex 中断不结束工具子进程 | 内核在 `turn/interrupt` 后按“命令行 + cwd”匹配 app-server 的子进程并结束（§3.4.1 已实测可行）；并考虑写岗 Codex 职位**每职位一个 app-server 进程**，让进程树归属无歧义（代价：每个 Codex 写岗多一个常驻进程） | 是否接受“写岗一职位一 app-server” |
| D2 | agy 只读仅宿主保证 | agy 只读职位固定 `mode: default` + 内核拒绝所有写 / 执行审批，界面标注“只读由宿主保证”；需要硬只读的岗位（审查官等）优先招 Claude 或 Codex | 是否接受该标注口径 |
| D3 | agy 无原生插话 | 回合中给 agy 职位的信排到下一回合；需要即时插话时由用户点“中断并发送” | 否（按此实现） |
| D4 | Codex 压缩后首条用量读数异常 | 压缩完成后的第一条读数标“估算”，M2 在长会话上复测 | 否 |
| D5 | Claude plan 模式写 `~/.claude/plans/`、agy plan 写 `~/.gemini/antigravity-cli/brain/` | read_only 职位不用 Claude plan 模式；agy 的计划文件属于 CLI 自身数据目录，不视为项目写入 | 否 |


## 7. 探针过程中的偏差与已知局限

- Claude 首轮中断测试因 CLI 自动后台化 `sleep` 而无效，已换前台 `node -e setTimeout` 重测（§2.2）。
- Codex 第一轮压缩测试等待的是 `thread/compacted`，0.172 不发该通知，超时后改为等待 `contextCompaction` item 重测（§3.3）。
- 调试期间一次误操作：`codex-trim-explore.mjs` 导入 `codex-probe.mjs` 时触发了后者的全量场景；随后用 `pkill -f 'codex app-server --listen stdio://'` 清理，该模式可能误伤本机同参数的其他 `codex app-server` 进程（ChatGPT 桌面端通常不使用这组参数）。已加入口守卫，后续只按探针自己的进程组清理。
- 每项能力只在一个模型上测试（见页首），不同模型的工具行为可能不同。
- `--append-system-prompt`、`_meta.antigravity.systemPrompt.append` 的效果未单测。
- 同后端多会话同时运行的并发上限未压测。

---

## 8. 沙箱兜底实测（权限降噪）

探针：`scripts/spike/claude-sandbox-probe.mjs`、`scripts/spike/agy-sandbox-probe.mjs`。环境：macOS、claude 2.1.330（haiku）、agy（gemini-4-hydrogen-medium）。每项均为实测，原始输出在 `scripts/spike/out/`（gitignored）。

### 8.1 Claude（`-p` + stream-json + `--permission-prompt-tool stdio` + `--permission-mode acceptEdits` + `--settings`）

`--settings` 注入的 JSON：`sandbox.enabled=true`、`autoAllowBashIfSandboxed=true`、`allowUnsandboxedCommands=true`、`failIfUnavailable=true`、`sandbox.filesystem.denyRead=[~/.ssh ~/.aws ~/.gnupg ~/.kube ~/.netrc ~/.npmrc ~/.config/gh ~/.git-credentials ~/Library/Keychains ~/.codex/auth.json ~/.claude/.credentials.json]`、`sandbox.filesystem.allowWrite=[".", <realpath $TMPDIR>]`、`sandbox.network.allowedDomains=[]`、`permissions.deny=[Bash(git commit:*), Bash(git push:*)]`。

| # | 场景 | 结果 |
|---|---|---|
| 1 | `python3 - <<"EOF"` 写工作区文件 | 写入成功，宿主 **0 条** control_request |
| 2a | `npm test`、`node --test` | 均通过，0 条 control_request（沙箱内放行） |
| 2b | 重定向到 `$TMPDIR` | 成功（allowWrite 含 `$TMPDIR` 的 realpath） |
| 2c | 重定向到 `/tmp/xxx` | 被拒（`operation not permitted`），除非把 `/tmp` 加入 allowWrite；`$TMPDIR` 的 realpath 在 macOS 为 `/private/var/folders/...` |
| 3 | `curl https://example.com` | 宿主收到 `can_use_tool`，`tool_name: "SandboxNetworkAccess"`，`input: {host: "example.com"}`，另有 `display_name`、`description`、`permission_suggestions`、`tool_use_id`；宿主拒绝后 curl 报 `CONNECT tunnel failed, response 403`，输出含 `<sandbox_violations>` |
| 4 | 读 `~/.ssh`、`~/.npmrc` | 被拒（`Operation not permitted`），0 条 control_request；`~/.aws/credentials` 本机不存在，未能验证 |
| 5 | 模型带 `dangerouslyDisableSandbox` 重试 | 宿主收到普通 `can_use_tool`，`tool_name: "Bash"`，`input` 里多一个 `dangerouslyDisableSandbox: true`（另有 `decision_reason_type`）。默认情况下模型会自己放弃重试，需要用户明确授权才会重试 |
| 6 | `git commit --allow-empty` | 被 `permissions.deny` 在 CLI 内拦下，宿主 **看不到 control_request**，只在 tool_use / tool_result 里看到命令与 "has been denied"；因此宿主侧需要自己从 tool_use 或 HEAD 变化发现尝试 |
| 7 | `touch ~/x`（家目录） | 被拒；工作区上一级目录恰好是 `$TMPDIR` 时写入成功（在 allowWrite 内） |

附带观察：

- 沙箱模式下 CLI 会在 cwd 下建一个空的 `.claude/.cc-writes`（git 不会列出，不影响 `git add -A`）。
- 链接 worktree（座位工作树）里 `git add` / `git status` / `git diff --cached` 在只放行 worktree 与 `$TMPDIR` 的情况下可以正常工作，不需要额外放行 `.git` 目录；`git commit` 被 deny 规则拦下。
- `git -c user.name=a commit ...`（带全局选项）不被 `Bash(git commit:*)` 前缀规则匹配，但在沙箱内会作为普通 Bash 审批到达宿主，由内核策略拒绝（`isGitCommitCommand`），HEAD 未移动。内核另在回合结束时对比 worktree HEAD 与记录值作为兜底。
- `claude sandbox status` 在 macOS 输出一行 JSON：`supported=true`、`unavailableReason=null` 表示平台支持，`enabled` 反映的是当前设置（不带 `--settings` 时为 false），`available/installed` 只描述 Windows 安装器。探测因此用 `supported && unavailableReason == null`，运行时再由 `failIfUnavailable` 兜底（沙箱起不来则会话报错，不会无沙箱裸跑）。

### 8.2 Antigravity（`agy acp --stdio --sandbox`，`mode: accept-edits`）

| 命令 | 到达 `session/request_permission` |
|---|---|
| `ls` | 0 条（agy 自身判为只读，直接放行） |
| `python3 -c "print(1)"` | 1 条，`kind: execute`，`rawInput: {CommandLine, WaitMsBeforeAsync, toolSummary}` |
| `touch ../outside` | 1 条（同形状；宿主拒绝，文件未创建） |
| `curl https://example.com` | 1 条（同形状） |

结论：`--sandbox` 不减少审批（只是限制终端），所有选项只有 `allow_once` / `reject_once`，没有 `allow_always`。agy 没有可用的沙箱兜底，只能靠内核策略（`$PWD` 归一化、项目验证脚本识别）降噪。
