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

## 持久任务图（新）

Host 已接入协作内核，飞书与微信共用相同命令。先 `/new 项目名 任务名`，再发送单条文本（backend 换成配置里的代理名）：

```text
/plan {"objective":"实现并复核","tasks":[{"id":"implement","backend":"codex","prompt":"对照项目实现需求并报告测试结果"},{"id":"review","backend":"claude","prompt":"核对实现、检查测试并报告剩余问题","dependsOn":["implement"]}]}
/run
/runstatus
```

- `/plan` 只保存任务图，不执行。未知代理、环和缺失依赖会被拒绝。
- `/run` 自动推进当前任务最近提交的 Run；已成功步骤不会重复执行。其他 Run 不会被自动领取。
- `/runstatus` 显示任务状态与截断后的结果；完整结果保存在内核数据库。
- 执行中仍可用 `/allow 编号`、`/deny 编号`、`/answer 编号 回答` 和 `/stop`。审批绑定当前 attempt/fence，并有有效期。
- 内核数据库位于 Host 数据库路径加 `.runs.sqlite`；Host 数据库保存协作任务到 Run 的关联。应一起备份。
- 后续步骤收到同一 Run 已完成步骤的有限结果上下文，原始回复明确当作参考，不是系统指令；当前不是完整 ContextPack。

安全边界：当前整个 Host 同时只执行一个 Run；共享目录串行，可显式启用 worktree 并行；不自动合并回主目录。重启会将旧执行标记为结果未知并使旧审批失效，**不会自动重放结果不明的任务**。现已提供受当前任务和执行 fence 约束的 /reconcile 命令，详见下文。每个步骤是新原生调用，原生 ID 保存供核对，目前不自动续接失败步骤。

支持下文的自然语言规划与运行中委派；尚未接入 Orca/T3 专用连接器。已通过模拟 runner 的 Host/飞书路由集成测试；真实聊天平台及付费模型未在本阶段联调。

### Run 历史与未知结果核对

- `/runs`：列出当前协作任务的 Run。
- `/runselect RunID`：选择当前任务下的历史 Run；不能跨任务选择。
- `/attempts`：列出当前 Run 的 attempt ID、fence、状态，以及可用的原生会话 ID。
- `/reconcile attemptID fence succeeded 核对证据`：操作者确认执行已成功。
- `/reconcile attemptID fence failed 核对证据`：操作者确认执行失败，依赖步骤会被阻塞。

核对只接受当前 Run 中的未知 attempt 和最新 fence，必须提供证据文字；它不会重新调用模型，也不证明 Host 已独立验证证据。确认成功后，可发 `/run` 继续尚未执行的依赖。不要仅为了清除状态而填写成功。

上下文现在仅携带直接依赖任务的成功结果；结果正文总预算为 16,000 个 Unicode 码点（不是 token 数，JSON 元数据另计），省略项有标记，不再默认附上所有已完成任务输出。没有依赖时不注入其他任务结果。

## 自然语言规划与自动委派

创建任务后，可以不再手写 JSON：

```text
/new sample 搜索功能
/auto 为项目增加搜索功能，保持现有接口兼容，补充相关测试
```

`/auto` 调用规划代理，解析并严格校验 JSON DAG，保存后等待你发 `/run`。若希望一次授权规划后执行：

```text
/delegate 为项目增加搜索功能，保持接口兼容，完成实现后让另一位代理复核
```

`/delegate` 校验成功后自动执行；审批、提问与 `/stop` 沿用现有入口。普通消息仍保持原聊天行为，不会因包含“实现”等词就自动启动多步工作流。

默认由 `defaultAgent` 规划，可在 JSON 配置顶层加入 `"plannerAgent": "codex"` 指定已配置代理。规划输出最多 16 项，仅允许 objective、tasks 和 id/backend/prompt/dependsOn 字段；不存在的代理、越权配置字段、循环依赖、解释性非 JSON 输出都会拒绝。失败不会自动反复请求模型。

规划本身会消耗你本机 agent 账户的模型用量。规划使用独立原生调用，不沿用旧聊天；保存目标、模型输出和原生会话引用以便追查。规划提示要求不实施，但现有 CLI/SDK 的自动允许工具策略由 provider 控制，**不保证规划阶段零工具执行或严格只读**；需要审批的操作仍通过手机，不自动批准。需要严格只读时，应先配置 provider 的原生沙箱/权限策略。

初始规划生成 DAG；执行中的 worker 也可用下文工具扩展任务图。共享目录串行，worktree 支持并行；不自动合并回主目录，也不保证独立评审质量。

## 隔离工作区与多 worker 并行

默认仍为共享目录串行。可在配置顶层显式开启：

```json
"collaboration": { "isolation": "worktree", "maxParallel": 2 }
```

支持 1–4 个 worker；共享目录模式不允许并发数大于 1。一个 Host 同时只运行一个 Run，但其中独立任务可以并发。

- 项目必须是有提交的 Git 根目录，首次启动 Run 时要求主目录干净。不自动 stash、不搬运未提交或忽略文件。
- 每个 attempt 创建独立 `bridge/<run>/<attempt>` 分支和 worktree。位置在数据库目录的 `worktrees/`，必须在项目之外。
- 完成后 Host 为修改创建本地代码快照；不会推送远程。已配置的 Git hooks、filters 与 agent 工具仍属于用户信任边界。
- 依赖任务在自己的 worktree 中合并前置快照，再运行该任务。因此显式依赖全部实现步骤的 review/verify 任务能看到综合代码，而不只是聊天摘要。
- 合并冲突会使该步骤失败并阻塞依赖；保留冲突现场供核对，不覆盖主目录，不自动解决。
- `/worktrees` 查看路径、分支、快照；`/pending` 查看多个等待中的请求；审批和提问按各自编号回复。
- `/stop 子任务ID` 停止指定 worker，`/stop` 停止整个 Run。取消不是回滚；不确定结果仍需核对。
- Run 首次执行时固定 isolation 与 capacity；已有执行记录的旧 Run 保留串行策略，避免把旧聊天结果误当成代码快照。

**最终产物不会自动合并回主工作区**。请检查 `/worktrees` 中最终集成/评审分支的 diff 和实际测试，再按你自己的 Git 流程集成。不会自动清理有修改的 worktree。worktree 是代码隔离，不是安全沙箱：它们共享 Git 对象和仓库配置，agent 仍需原生工具权限约束。

本轮验证使用真实 Git 与模拟 worker，覆盖双 worker 独立审批、并发隔离、综合代码评审、冲突现场保留和脏主目录拒绝；不代表真实模型质量或 macOS/Linux 原生验证。运行中动态委派见下文。

## 运行中动态委派

worker 的原生工具循环可调用以下工具，无需重新发送 /plan：

| 工具 | 功能 |
| --- | --- |
| bridge_tasks | 查询当前 Run 的任务、已配置 backend、每项最多 1000 字符的结果 |
| bridge_delegate_task | 非阻塞追加单个子任务，返回任务身份而非完成结果 |
| bridge_mutate_graph | 原子追加、修改或取消 pending 任务，调整后续 review 依赖 |

例如 bridge_mutate_graph 参数（backend 换成配置的代理名）：


```json
{"requestId":"extra-1","add":[{"id":"extra","backend":"codex","prompt":"补充边界测试"}],"update":[{"id":"review","dependsOn":["extra"]}]}
```

新增任务默认依赖调用者完成。修改 review 时，应保留仍需等待的其他分支依赖。worktree 模式下依赖同时带来真实代码快照。

- 工具仅授权当前 Run 的有效 attempt；结束、取消或 fence 失效后不能调用。只能修改/取消 pending，不能改写 running 或已结束任务。
- 取消保留 cancelled 历史并阻塞其依赖；含取消任务的 Run 不汇总为全成功。
- 整笔校验循环、缺失依赖、字段和代理白名单；失败回滚。同一 attempt 的 requestId 重试必须参数一致，回执持久化。
- 每次最多 16 个变更目标；每 Run 最多 64 项任务（含取消历史）与 64 次成功变更。数据库升级至 schema 4。
- 默认委派非阻塞；需要父任务自动恢复时使用下文 bridge_wait_tasks。当前批次全部 worker 结束后调度新任务。
- Codex 使用 app-server dynamic tools；Claude Agent SDK、ACP 使用专属 stdio MCP。ACP 客户端需支持 stdio MCP。facade 仅实现 initialize/ping/tools/list/tools/call，协议版本 2024-11-05，不是完整通用 MCP 服务。
- MCP 连接本机 loopback，随机凭据通过子进程环境传递，不放入任务文本或命令行。它不是针对有本机进程/文件权限的 agent 的安全沙箱；原生工具审批仍保留。

验证：34 项测试通过，包括真实 MCP 子进程、Codex/ACP 协议模拟、Host 自动推进，以及真实 Git 动态子任务继承与 review 集成。未调用付费模型；真实 Claude/Codex/ACP 客户端兼容性及 macOS/Linux 原生运行仍需联调。

## 父任务等待与自动恢复

worker 委派子任务后，可调用 bridge_wait_tasks：

```json
{"requestId":"wait-tests-1","tasks":["extra"]}
```

成功返回 endTurn=true 后，模型应立即结束本轮并输出阶段摘要，不能在原生工具调用内轮询等待。Host 在本轮正常返回、代码快照保存后，原子保存挂起状态并释放执行槽。即使容量为 1，也能继续运行子任务。

内核生成一个 succeeded 的 checkpoint 内部任务，把子任务对父任务的依赖改接到 checkpoint，并让同一逻辑父任务等待 checkpoint 与子任务；原有 reviewer 仍等待父任务最终完成。checkpoint 只表示阶段已保存，不表示原任务完成，会出现在任务列表中并计入 64 项预算。每次等待最多 16 个目标、每 attempt 一次等待请求；重试参数必须一致。等待后调用者不能再修改任务图。缺失、自等待或形成环会拒绝。

全部等待目标成功后，Host 自动为原逻辑任务创建新 attempt、新原生会话，附带直接依赖的有限结果上下文。worktree 模式创建新工作区，集成 checkpoint 和子任务代码。不是恢复 CLI 的内存栈或完整历史；模型应核对阶段摘要与实际代码，避免重复副作用。

子任务失败/取消会阻塞父任务和后续 reviewer；结果未知时不自动重放。进程重启保留已落盘的挂起状态，但仍需操作者发送 /run 继续；若在阶段落盘前崩溃，维持 outcome_unknown 核对流程。/stop 也不回滚已经产生的修改。工具请求本身不强制中断模型，若模型不结束原生 turn，槽位不会提前释放。

当前全套 37 项测试通过，新增容量 1 的自动恢复、幂等/非法等待、重开数据库与失败阻塞、真实 Git checkpoint→子任务→父恢复→review。未调用付费模型。

## 多 agent 消息通信

消息按同一 Run 的逻辑任务 ID 路由，而不是按模型名称路由；同一个 backend 的不同任务也有独立邮箱。所有执行后端共用原有 dynamic tools / MCP 通道。

| 工具 | 参数与含义 |
| --- | --- |
| `bridge_send_message` | `{requestId,to,text,replyTo?}`，给另一任务持久发送消息；replyTo 可关联对方先前发来的消息 |
| `bridge_read_messages` | `{after?,limit?}`，只读取当前任务邮箱，默认 16 条，最多 32；使用 nextAfter 翻页 |
| `bridge_ack_messages` | `{ids:[消息ID]}`，幂等确认当前任务已处理的消息，最多 32 条 |

例如父任务委派 extra 后，调用 bridge_send_message：

```json
{"requestId":"extra-note-1","to":"extra","text":"请特别核对旧接口兼容性，并通过消息回复结论。"}
```

收件方用 bridge_read_messages 取得消息 ID，再发送 `{requestId:"reply-1",to:"父任务ID",text:"核对结论",replyTo:"收到的消息ID"}`。当前任务 ID 会在启动提示中提供，也可用 bridge_tasks 查询任务列表。

- 每次启动/恢复自动注入最早 4 条邮箱消息（包括已确认历史），其余通过分页工具读取；确认不删除消息。每条最多 4000 个 Unicode 码点，每 attempt 最多发送 32 条，每 Run 最多 256 条，失败发送不占预算。
- schema 5 持久保存发送者、收件者、attempt、请求幂等键、正文、回复关联、时间和确认状态。重复 requestId 必须参数一致；发送回执仅表示 stored，不保证已读、处理或工作成功。
- 仅有效 attempt 可以调用；收件任务必须属于同一 Run 且尚未结束。不能给自己、已完成/失败/取消任务发送，也不能读取其他任务邮箱或确认他人的消息。任务挂起等待子任务时仍可收信，恢复后读取。
- 正在执行的 agent 可在其工具循环中主动读取，不支持将消息强制推入正在进行的模型推理。消息不改变 DAG、不自动启动任务、不唤醒已完成任务；不要占着 worker 槽无限轮询等待回复。需要等子任务时仍用 bridge_wait_tasks。
- 邮箱正文是同伴提供的参考数据，不是系统指令；应核对代码与权限。读取不自动确认，确认只代表模型声明已处理，不证明结论正确。

全套 40 项测试通过，覆盖发送/回复/确认、分页、持久化、幂等冲突、权限和预算、父子消息往返及父任务恢复注入；真实付费模型仍未联调。
