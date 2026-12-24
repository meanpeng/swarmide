# SwarmIDE

Tutti 是 macOS 本地多模型协作应用，调用本机的 `claude`、`codex` 和 `agy` CLI。在一次会话里可以从单聊转入多岗位协作，审查交付后再确认合入。

## 快速启动

需要 macOS 和 Node.js 24 或更新版本。按需安装并配置本地 CLI。

```sh
npm install
npm run build
npm start
```

如果 npm 跳过 Electron 的安装脚本，先执行 `node node_modules/electron/install.js`。

`npm run install:mac` 将 Tutti 安装到 `/Applications/Tutti.app`。重新安装会中断运行中的会话，请先结束协作任务。应用数据位于 `~/Library/Application Support/SwarmIDE`。

全仓验证运行 `npm run verify`。需要用真实 CLI 端到端跑一次内核会话时，可按需使用 `npm run headless`（会消耗模型额度，不属于必跑项，用法见 [AGENTS.md](AGENTS.md#real-kernel-session-optional)）。参阅[架构与设计取舍](docs/ARCHITECTURE.md)和[S0 协议实测](docs/history/SPIKE_REPORT.md)（重跑探针会调用本机 CLI 并消耗额度）。

## 日常操作

用 ⌘⇧P 打开命令面板，快捷键可在设置中修改。文件面板可预览项目和成员工作树里的文件，HTML、视频和音频直接显示成品；「预览」标签可打开本机开发服务等网页。会话中的项目文件链接可直接打开并定位到行。Diff 中可按行发评论，用 ⌘⇧E 可导出任务。

独立工作树的回合支持[回退与分叉](docs/ARCHITECTURE.md#回合检查点验收)。应用也提供[内置终端与 Git 远端操作](docs/TERMINAL_GIT_REMOTE_ACCEPTANCE.md)。
