# Agent Bridge

在手机上给本机代理分配开发任务、回答追问，并把同一个任务交给另一位代理继续。电脑上的 Host 直接连接各代理的原生协议，使用你从配置中选择的项目目录。可在 Windows、macOS 和 Linux 上运行。

## 一次协作

1. 私聊机器人，发 `/new sample 审查导出功能`。
2. 发 `codex: 检查导出逻辑，列出风险`。
3. 发 `交给 claude: 对照代码复核上面的结论`。Claude Code 会收到 Codex 上一条回复和你的新任务。
4. 代理提问时，按消息上的编号发 `/answer 编号 回答`。工具审批用 `/allow 编号` 或 `/deny 编号`。
5. 发 `/history` 看谁发了什么。电脑重启后可用 `/list` 和 `/switch 任务ID` 继续。

两个代理在同一项目里按轮次执行，各自保留原生会话。任务、消息、交接和审批决定写入本机 SQLite。当前版本每个 Host 同时执行一轮。重启时，未结束的运行会标为中断，待处理的审批会失效。

## 安装

需要 [Node.js](https://nodejs.org/) 22.13 或更新版本。为准备使用的代理安装客户端并完成登录。

```sh
npm ci
node -e "require('node:fs').copyFileSync('config.example.json', 'config.json')"
mkdir sample-workspace
npm start -- --check
```

在 `config.json` 的 `projects` 里添加你自己的项目名称和目录。相对路径从配置文件所在目录解析。示例 `sample-workspace` 可以换成任何你允许通过手机操作的目录。本机配置、聊天凭据、SQLite 和会话文件请留在你的机器上。

配置一个聊天入口后，运行 `npm start`。要保持手机可用，可以用该电脑的日常账号配置任务计划、launchd 或 systemd 用户服务。电脑需要保持开机和联网。可用 `npm start -- --config 路径` 指定配置文件。

### 飞书

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，启用机器人能力，在事件与回调中选择长连接，添加 `im.message.receive_v1` 并发布版本。申请机器人单聊读取权限 `im:message.p2p_msg:readonly` 和发送权限 `im:message:send_as_bot`。

在运行 Host 的环境里设置 `AGENT_BRIDGE_FEISHU_APP_ID` 和 `AGENT_BRIDGE_FEISHU_APP_SECRET`，在配置的 `feishu.owner` 填允许操作的账号 Open ID。Host 启动后，从该账号私聊机器人。国际版 Lark 配置 `domain` 为 `lark`。同一应用请只运行一套桥接。

### 微信

微信文本入口使用 iLink 机器人凭据。在配置中加入 `"weixin": { "owner": "你的 iLink 用户 ID" }`，并在本机环境设置 `AGENT_BRIDGE_WEIXIN_TOKEN`。目前入口需要已有的 iLink 凭据，安装流程尚未包含扫码配对。飞书和微信同时配置时，两个账号应由同一个操作者使用。两边可打开同一任务。图片、附件和群聊暂未接入。

## 执行代理

| 协议 | 配置 |
| --- | --- |
| Codex App Server | `{ "protocol": "codex", "command": ["codex"] }` |
| Claude Agent SDK | `{ "protocol": "claude" }` |
| ACP | `{ "protocol": "acp", "command": ["你的客户端", "其 ACP 参数"] }` |

`agents` 的键是你在手机上使用的代理名。ACP 是扩展入口，任意兼容客户端可以配置为第三位或更多代理。具体客户端的登录、权限和恢复能力取决于其原生协议。Windows 上如果 Codex 或 ACP 客户端只有 `.cmd` 启动脚本，请配置原生可执行文件，或将 Node 可执行文件和客户端 JS 入口分别填进命令数组。

## 查看本机历史

| 命令 | 用途 |
| --- | --- |
| `/projects` | 查看可操作项目 |
| `/agents` | 查看配置的代理与协议 |
| `/native 1 sample` | 列出已授权目录下的原生会话 |
| `/transcript claude:会话ID 1` | 查看原生会话的文本 |
| `/resume claude:会话ID` | 将旧会话绑定到当前尚未使用的协作任务 |
| `/stop` | 停止本轮执行 |

`npm start -- inventory` 在本机扫描受支持的历史存储，默认只输出数量。加 `--paths` 可在本机查看分目录统计。手机入口只返回配置目录内的历史。扫描覆盖 Codex 本地索引中没有显式账号归属的会话，以及 Claude Code、Gemini CLI、OpenCode 和 Pi 的本机存储。原文查看覆盖 Codex 索引、Claude Code 和 Pi，旧会话绑定支持 Codex 和 Claude Code。各代理在 Agent Bridge 中产生的对话可用 `/history` 查看。新版使用独立状态库，旧桥接的任务记录暂无自动迁移。

## 开发

运行 `npm ci` 和 `npm test`。Host、原生客户端驱动、历史扫描和聊天入口分别在 `src/` 中。开源许可见 [MIT](LICENSE)。
