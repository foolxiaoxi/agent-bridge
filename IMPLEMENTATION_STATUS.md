以下早期章节按实施顺序保留；当前能力以文末最新章节和 README 为准。

# 实施状态

以 Node 主程序为产品基线（用户已确认）。本文件只记录实际交付，不代表整体方案完成。

## 本轮已实现

- `src/orchestrator.mjs`：独立 SQLite orchestration store，Run / Task DAG / Attempt / journal / outbox。
- 幂等提交、循环依赖拒绝、容量限制、并发执行 seam。
- 完成回报的 attempt fence、精确重复完成的幂等处理。
- 重启后 queued outbox 可领取；过期的已领取调用进入 outcome_unknown，不盲目重放。
- 新增 lease heartbeat、证据式 reconcile、失败依赖传递与 Run 状态汇总。
- schema v2 添加持久审批，绑定 attempt/fence/TTL，拒绝错误归属与冲突决定。
- v1 到 v2 非破坏升级；未来版本在变更表前拒绝。
- 11 项内核测试 + 4 项原 Host 回归测试全部通过，无付费模型调用。

Host 已通过 RunService 接入内核；飞书和微信共用 /plan、/run、/runstatus，原有单轮命令保留。plan 目前由操作者提交 JSON，不是模型自动规划。审批沿现有编号入口绑定持久请求。

## 运行测试

```sh
node --test test/orchestrator.test.mjs
```

## 尚未完成

- 模型自动规划与可调用委派工具；Orca/T3 专用控制面。
- 审批执行确认与后台过期扫除、持久取消语义、mailbox。手机审批路由与 /stop 中止信号已接通。
- reconcile 目前是可信服务 API，还没有 provider 自动核对与 owner 授权入口。
- context pack、worktree、artifact、自动集成与验收。
- Orca / T3 / DSH 专门连接器及版本契约验证。
- 原生三平台测试、安装向导、桌面/Web UI 与发布。

`tick` 仍是有限调度入口，默认一分钟 lease、20 秒续租，可配置；非协作 backend 可能忽略 AbortSignal，尚无强制进程停止保证。backend 抛异常或取消时保留不确定状态，不把传输错误当作可安全重试。失败依赖会递归 blocked。审批决定不等于原生工具已经执行，必须由 adapter 另行应用并回报。未知结果核对要求显式证据，不会自动重放。

`kernel/` 是本轮早期 Go 验证原型，四项 Go 测试和 fake demo 已通过；不是产品依赖。Linux/macOS 交叉编译尝试被仓库 ownership 导致的 VCS stamping 错误阻断，未宣称通过；没有原生运行验证。不恢复已被另一条工作线删除的旧 overlay。

Node 测试最初发现 Windows 临时目录清理顺序导致 EBUSY，调整后四项通过；当前测试数据库留在系统临时目录，连接会关闭。

后续先补租约/核对、授权、审批和隔离边界，再接真实执行。不能用通用进程执行接口绕过现有 Host 的单轮与审批保护。

## Host 集成验证

新增 src/run-service.mjs；任务图关联与原生执行 ID 存 Host 库，内核状态在独立 runs 库。按 Run 范围调度，当前全 Host 单执行槽，不开放共享目录并行。重启将旧执行 fencing 为 unknown，旧审批失效，不自动继续执行。

17 项测试全部通过：11 内核 + 4 原 Host + 2 RunService/飞书授权集成。fake runner 验证依赖上下文、编号审批、重复启动不重做成功任务以及未请求 Run 不被领取。未连接真实飞书/微信，未调用付费模型，未修改用户项目。两库关联存在跨库提交边界，当前 /plan 相同内容可补建关联，但尚无通用两库恢复扫描。

## 手机恢复与上下文增量

新增 /runs、/runselect、/attempts、/reconcile；仅对当前已授权协作任务的 Run 操作，核对绑定最新 fence 并要求证据文本，不自动重执行。Run 选择持久化。新增 src/context-pack.mjs，只携带直接依赖的成功结果，结果正文预算 16000 Unicode 码点，显式记录省略；不是精确 token 限制。19 项测试全部通过，包括手机核对不重放、跨任务选择拒绝和 Unicode 预算。证据当前为操作者声明，尚无 provider 自动验证与两阶段确认。

## 自然语言规划

新增 src/planner.mjs 与 /auto、/delegate。规划通过现有 provider runner、可选 plannerAgent、独立原生调用生成任务图；严格字段/代理/数量校验后由内核校验 DAG。/auto 只保存，/delegate 自动执行。23 项测试全部通过，含预览不启动 worker、自动依赖委派、非法 DAG 无残留与配置注入拒绝。未调用付费模型、未真实聊天联调。规划提示不是只读沙箱，provider 自动允许的工具不能由提示词保证禁止；需要审批的操作仍走手机。当前静态 DAG，不是动态模型委派工具。

## 隔离并行 worker

新增 Workspaces 管理器，collaboration 配置可选 worktree 模式并发 1–4；shared 仅允许 1。Run 固定执行策略，旧已有执行的 Run 保留 shared。每 attempt 独立分支/worktree，Host 捕获本地 Git 快照，依赖在后续 worktree 合并；冲突确定失败并保留现场。主工作区不自动集成、不自动清理。并行审批改为 Map 按请求 ID 路由，支持 /pending 和 /stop taskId；请求取消可分别退出。没有承诺 worktree 是沙箱或独立评审一定正确；尚无动态 DAG 与模型原生委派工具。

## 运行中动态 DAG 与通用子任务工具（当前）

新增 dynamic-graph、runtime-tools、tools-stdio。worker 可查询任务、非阻塞委派、原子更新/取消 pending DAG；包含完整图校验、backend 白名单、attempt/fence/lease 校验、持久幂等回执。schema 3 新增 graph_receipts。取消保留历史，阻塞依赖。每调用最多 16 个目标，每 Run 最多 64 项任务和 64 次成功变更。

Codex 注入 dynamic tools；Claude SDK/ACP 注入 scoped stdio MCP。Host 自动推进更新后的图；原生调用返回后关闭工具，再捕获代码快照。worktree 中动态子任务继承依赖代码，review 可重接依赖。当前有批次屏障，不支持父任务阻塞等待/slot 让渡/自动唤醒；使用后续 continuation。

全套 34 项 Node 测试通过，无失败/取消/跳过，含真实 Git 父→子→review、真实 MCP 子进程及 Codex/ACP 模拟协议。未调用付费模型，真实 Claude MCP、真实 Codex/ACP 版本与三平台原生运行尚未联调。MCP facade 支持所需基础工具方法、协议 2024-11-05；本机 capability 不是恶意进程隔离。

仍未完成：通用 mailbox、任意运行中 agent 消息、自动质量验收/主目录集成、专用连接器、安装与发布 UI。未知结果仍需证据核对。

## 父任务挂起与自动恢复（最新）

schema 4 增加 task_waits；bridge_wait_tasks 持久化等待请求，模型正常结束 turn 后，tick 原子保存 checkpoint、重接依赖、关闭旧 attempt 为 suspended 并释放执行槽。父任务保持相同逻辑 ID，子任务成功后调度新 attempt，注入 checkpoint/子任务上下文；worktree 恢复集成真实代码快照。原有 reviewer 等待父任务最终结果。

等待是协作式结束 turn，不是保持原生工具调用阻塞，也不是恢复原生会话内存栈。当前批次屏障仍在；重启不自动启动 Run，需 /run。阶段落盘前异常仍进入 unknown，不盲重放。子失败/取消阻塞父任务。每次最多 16 个等待目标，checkpoint 计入 64 任务预算，等待请求幂等且校验循环。请求后禁止调用者进一步 mutation。

37 项完整测试通过（0 失败/取消/跳过），新增单槽自动恢复、等待重试/非法输入、数据库重开及子失败传播、真实 Git 的 checkpoint/子代码继承与最终 review。真实付费 provider 尚未联调。

## 多 agent 持久邮箱（最新）

schema 5 新增 agent_messages 和收件索引。bridge_send_message / bridge_read_messages / bridge_ack_messages 接入所有现有 scoped 工具通道。按同一 Run 的逻辑任务 ID 路由，包含幂等发送、回复关联、分页游标、幂等确认、状态与租约检查、正文及消息预算。Host 启动/恢复注入最早 4 条消息及分页游标；运行中的模型通过工具主动读取，不强制中断推理。

已完成父→子备注、子→父回复、父自动恢复时注入回复的端到端测试。40 项全套测试通过，0 失败/取消/跳过，另覆盖跨 Run/自发送/结束收件者拒绝、部分确认事务回滚、重开数据库保留消息、预算与重试。没有付费模型调用。

存储、读取、确认处理与实际完成严格分开；发消息不改 DAG、不自动唤醒结束任务。没有通用消息等待/推理中实时注入/广播或跨 Run 邮箱。历史章节中的“尚无 mailbox”已由本节取代。实现分支 feat/agent-mailbox。
