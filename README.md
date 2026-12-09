# Agent Bridge

在手机聊天里指挥 Windows、macOS 或 Linux 上的 Codex 和 Claude Code。电脑上的桥接进程收取消息，使用已登录的本地 CLI 访问项目。IDEA 可以继续用来浏览、调试和修改同一目录，无需给手机安装或连接 IDEA 客户端。

## 在飞书或微信里操作

| 输入 | 行为 |
| --- | --- |
| `/new 审查导出功能` | 开新协作任务 |
| `codex: 读导出代码，列出边界条件` | 交给 Codex，后续普通消息也进入这条 Codex 会话 |
| `交给 claude: 审查上面的结论，并对照项目代码` | 把上一位代理的最后一条回复交给 Claude Code，并指定它作为当前代理 |
| `claude: 查构建脚本` | 启用同一任务中的 Claude Code 会话。这条命令不会附加 Codex 的上条回复 |
| `记录` 或 `记录 2` | 查看当前任务的聊天记录，包含发送者、时间、交接、追问和审批 |
| `/list`、`/switch 2` | 列出此工作目录里的协作任务，恢复第 2 条 |
| `代理` | 查看此桥接配置的执行代理和可用适配器 |
| `项目`、`项目 示例项目` | 按实际工作目录列出有历史的项目，可按路径搜索 |
| `历史 示例项目`、`历史 2 codex` | 搜索本机历史。可按目录、标题或代理筛选，并通过页码查看 |
| `对话 codex:会话ID` | 查看该会话的文本。旧消息用 `对话 2 codex:会话ID` 查看 |
| `/new 接续旧任务`，再发 `恢复 claude:会话ID` | 将对应原生会话关联到新协作任务，下一条消息从旧项目目录续接 |
| `/stop` | 停止正在执行的一轮 |

代理提问后，请在原聊天里直接回答。工具审批按 cc-connect 的提示回复。每个协作任务只执行一个代理的当前轮次。如果要让两位代理同时修改代码，需要先给它们准备独立 worktree，本版没有自动合并。

## 运行

1. 安装并登录本机的 Codex 和 Claude Code，确认它们能访问项目目录。复制 [config.example.toml](config.example.toml) 到 `config.toml`，设置 `AGENT_BRIDGE_WORKDIR` 为绝对路径。Windows 如果只有 `codex.cmd` 启动命令，可在配置的 `cmd` 里填原生 `codex.exe` 路径。
2. 飞书使用企业自建应用机器人，开启长连接与 `im.message.receive_v1`，开通并发布单聊收发权限。设置 `AGENT_BRIDGE_FEISHU_APP_ID` 和 `AGENT_BRIDGE_FEISHU_APP_SECRET`，把配置中的 `allow_from` 换成你自己的 Open ID。试用时使用独立飞书应用。已有桥接迁移到同一应用时，先停止原进程，因为飞书会把事件分发给同一个 App ID 的多个连接。
3. 在电脑上运行对应的二进制文件，例如在 PowerShell 里执行 `& .\dist\agent-bridge-windows-amd64.exe --config .\config.toml`。macOS 或 Linux 可执行 `./dist/agent-bridge-<系统>-<架构> --config ./config.toml`。
4. 个人微信使用同一个项目下的 `weixin` 适配器。按 [cc-connect 微信接入说明](https://github.com/chenhg5/cc-connect/blob/v1.5.2/docs/weixin.md) 扫码，再确认 `allow_from` 只包含你自己的微信账号。启用两个入口时，它们应由同一个操作者使用。任务列表可以跨入口访问，各入口当前打开的任务独立选择。

桥接适合用 Windows 任务计划、macOS launchd 或 Linux systemd 以日常开发账号启动。后台启动需要让进程获得同一账号的 CLI 配置和环境变量。手机侧只需要聊天客户端，电脑需要保持联网，休眠期间连接会暂停。

## 代理与项目发现

`inventory` 是本机只读命令，会输出编译进程序的适配器、PATH 上检测到的常见 CLI，以及能从原生存储识别的会话目录、标题、时间和 ID。可在无聊天凭据的情况下运行：

```powershell
& .\dist\agent-bridge-windows-amd64.exe inventory
```

- 自动扫描 Codex（本地无账号归属的会话）、Claude Code、Gemini CLI、OpenCode 和 Pi 的标准存储。只检查当前 Windows/macOS/Linux 用户可访问的会话数据。仅保存在云端、没有工作目录信息、存储格式尚未支持的历史不会自动出现。已删除项目会出现在本机清单，但不能在聊天里续接。
- 手机端默认只显示当前工作目录及子目录，`history_roots` 可以添加多个项目的上级目录。目录匹配会解析符号链接。不要把整个用户目录加入多人可访问的机器人。
- 本机 `inventory` 显示已编译的适配器与检测结果。实际工作需要在 `[projects.agent.options.workers.<名称>]` 指定 `type`，并按代理安装 CLI、完成登录或配置 API。配置后发 `<名称>: 任务`，或发 `交给 <名称>: 任务`。例如 `交给 gemini: 检查测试方案`。
- 内置 cc-connect v1.5.2 注册的代理，包括 Claude Code、Codex、Gemini、Cursor、GitHub Copilot、OpenCode、Antigravity、iFlow、Kimi、Pi、Qoder、Reasonix、Devin、tmux 和 ACP。ACP 可以为其他兼容的命令（例如 DSH）定义自有名称。各适配器的原文读取、续聊和审批能力取决于客户端协议。没有历史读取接口的代理仍可在新协作任务中执行。
- Codex 新版存储优先读取本机对话索引，并回退到原生历史接口。Claude Code 和 Pi 使用适配器读取对话。Gemini 和 OpenCode 在本版以列表发现和原生续接为主。

## 本机数据

每项协作任务有独立 ID，Codex 和 Claude Code 各有自己的原生会话 ID。记录和关联保存在 `data_dir` 下的 `collaboration-*.sqlite`。重启后可继续已落盘的任务，重启时仍在等待的审批应重新发起。

飞书里的「记录」按时间分页显示文本摘要，SQLite 保存完整的已记录文本。记录涵盖通过本工具发出的任务和公开的交互。已存在的原生历史留在各代理目录，可通过 `历史` 查找。`/list` 显示当前项目和 `history_roots` 范围内的协作任务。

默认交接上一位代理最后一条回复，最多 8,000 字符，并保留接收者自己的原生上下文。配置面向单操作者，聊天账号应固定到个人白名单。协作数据库包含项目对话，应存放在本机的非共享位置。

## 构建

需要 Node.js 22、Git 和 Go 1.26 或更新版本。构建脚本拉取 cc-connect `v1.5.2`，叠加本目录 `overlay`，构建原生代理和聊天适配器。已有源码时，也可把 `CC_CONNECT_SOURCE` 指向兼容的本地源码目录。产物在 `dist/`。

```sh
node build.mjs --test
node build.mjs windows/amd64 darwin/arm64 linux/amd64
```

构建参数还接受 `darwin/amd64`、`linux/arm64` 和 `windows/arm64`。`--test` 在本机运行协作回归测试和 cc-connect 的关键会话测试。Codex 使用 App Server，Claude Code 使用 cc-connect 的交互式适配器，二者的权限请求继续由桥接处理。

## 许可证

本仓库编写的代码和文档采用 [MIT 许可证](LICENSE)。构建依赖 [chenhg5/cc-connect v1.5.2](https://github.com/chenhg5/cc-connect/tree/v1.5.2)。该版本的 README 标注为 MIT，标签中未包含单独的 `LICENSE` 文件。本仓库发布 Agent Bridge 的增量源码，构建时从上游获取 cc-connect。
