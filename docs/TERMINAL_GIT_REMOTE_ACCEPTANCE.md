# 终端与 Git 远端：验收说明

## 自动化
- `npm run verify`（全量门禁，阶段见 [AGENTS.md](../AGENTS.md#commands)）通过；`npm run install:mac` 在安装前会再跑一遍 verify，并在签名后的 .app 里加载打包进去的 node-pty、真实跑一条 PTY 命令，失败则中止安装。
- 内核 `packages/kernel/test/terminal-remote.test.ts`：
  - 假 PTY：生命周期、每任务 8 个上限、2ms 输出合并（突发只发一个事件，历史立即更新）、已退出记录最多 4 条且历史截到 16KB、关闭进行中时 `close / closeTask / shutdown` 汇合同一个 kill（只 kill 一次）、resize 透传。
  - 真实 node-pty：cwd、`stty size` 验证 resize、Ctrl-C 后 shell 仍可用、关闭时前台与后台两个忽略 HUP 的作业（各自上报 PID）都被清掉。
  - 本地裸仓库 push：首推设上游、再推、游离 HEAD / 无远端被拒、分叉不 force、`remote.origin.push=+…` 强推映射被完整 refspec 覆盖、分支与标签同名。
  - gh 以注入的假 runner 覆盖：`gh api` 创建 PR 的显式坐标（fork / 跟踪分支与推送位置不同 / 同仓与组织 / 多远端无默认仓库拒绝 / 单一仓库无需默认 / HEAD 超前视为未推送 / URL 无法识别 / 各类 gh 失败原样报出），checks 解析、无 PR、缺 gh、未登录。
  - RPC：按任务解析 cwd、纯对话与已归档任务拒绝、归档与 shutdown 都会关终端。
- 桌面 `apps/desktop/src/renderer/components/TerminalAndRemote.test.tsx`（xterm.js 在 jsdom 下用假实现）：新建 / 输出 / 键入与 resize 转发 / 关闭并释放；重新进入时回放历史；连续退出 5 个只保留 4 个标签；推送二次确认、PR 表单、CI 列表。

## 打包后真实冒烟（已做）
方法：`node scripts/install-mac.mjs --dest /tmp/x/Tutti.app` 产出真实 .app（Electron 45.6.0，x64），再用 .app 自带的 Electron 二进制以 `ELECTRON_RUN_AS_NODE=1` 加载 `Resources/kernel/packages/kernel/src/terminal/manager.js`（即打包产物里的内核终端代码与打包进去的 node-pty），在默认 shell（zsh 登录 shell）里执行：
1. 交互命令且位于指定 cwd — 通过
2. `resize` 后 `stty size` 为新尺寸 — 通过
3. `sleep 30` 后 Ctrl-C 中断，shell 继续可用 — 通过
4. `vim`：进入 / 退出备用屏幕、运行中 resize、`:q!` 退出后 shell 恢复 — 通过
5. 后台作业忽略 HUP，关闭终端后该进程消失 — 通过

边界：本环境里直接启动 .app 的图形界面会被系统以 SIGKILL 终止（连最小的 main 脚本都起不来），所以没能在 utilityProcess 内跑同一脚本，也没做 UI 级点击。请在本机双击安装后手动验一次：
1. 打开任务 → 顶栏“内置终端”（或 ⌃`）→ 新建；`pwd`、`ls`；成员有工作树时可在下拉里选其工作树；`vim` / `htop` / `top` 可正常显示与退出；拖动窗口或抽屉后 `stty size` 随之变化；`sleep 100` 后 Ctrl-C 可中断；收起再展开输出仍在。
2. Diff → 主工作区 → “远端”条：点“推送”→ 变为“确认推送 <分支>”再点一次才执行。
3. “创建 PR”→ 填标题 → 提交，出现 PR 链接；fork 工作流（origin 为自己的 fork、gh 默认仓库为 upstream）应创建在 upstream 上。
4. “CI 状态”：无 PR 时显示原因；有 PR 时列出每项检查。
5. 退出应用后 `pgrep -fl zsh` 不应残留终端 shell。
