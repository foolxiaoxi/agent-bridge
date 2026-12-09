# Agent Bridge 通用协作内核设计

状态：设计基线，尚未实现。依据当前 overlay 源码以及已分析的 Orca / T3 Code / DeepSeek Harness 实现。本文不把计划功能标为现有能力。

## 产品目标

用户在自己的 Windows、macOS 或 Linux 设备上安装 Host，用自己的模型账号和本地项目，通过飞书、微信或应用界面发起持续、多步骤、多 agent 协作开发。不依赖开发者电脑上的路径、账号、端口或 CLI 安装位置。手机是控制入口，不承载本地工具执行。

“通用”表示可探测、可配置、有明确能力降级，不表示无需账号、无需安装 agent，或所有 provider 均支持相同功能。微信接入的可发布性、平台授权和稳定性须单独验证，不能以个人账号能扫码证明商业通用性。

## 当前实现基线

- session.go:58：每协作任务只允许一个活动 worker，不是并行调度器。
- session.go:87：交接仅携带上一条回复，最多 8000 字符，不是任务知识与证据管理。
- store.go:30：已有 tasks / native_sessions / events；没有 Run DAG、Attempt、审批状态和 outbox。
- build.mjs:59：Go 交叉编译并启用 no_web，不等于三平台经过原生运行验证，也没有随包应用 UI。
- configureWorkers 可以配置 provider，ACP 可作为 DSH 接入入口；这不代表已继承 DSH 内部 Team 或 fork 能力。
- 当前安全模型为单操作者；首版继续每安装实例一个 owner，多个入口需要显式绑定同一 owner。多人和多租户不应无意中混入。

## 目标分层

入口适配器（飞书 / 微信 / Web / 桌面）
→ 身份验证、owner 绑定、消息去重
→ 统一 Control API（命令 / 查询 / 事件订阅 / 审批）
→ 协作内核（Run / Task DAG / Attempt / Mailbox / Approval / ContextPack）
→ durable store + transactional outbox
→ Scheduler / Effect workers
→ Execution backends（原生 CLI、ACP、Orca 连接器、T3 MCP 连接器）
→ 本机 agent 与受授权 workspace

任何入口都只能调用同一服务方法，不能把调度逻辑藏在聊天命令处理器。桌面应用只是 Host 的壳；云 relay 可选，不应成为本地运行的前置依赖。

## 集成策略：统一语义，保留原生能力

### Native provider

保留 cc-connect 已有 agent / channel 适配器。用新的执行边界包装，而不是立即重写所有 provider。把 core.Event 转换为结构化 execution events，同时保留 raw/native refs 方便定位。CLI 在用户设备通过 PATH、明确配置和平台安装源探测，不硬编码开发机路径。

### DSH

基础层通过 dsh --profile acp 控制独立运行时。内部 spawn / fork / Team 是否能从该接口暴露，必须进行协议能力验证；不能按包名承诺。高级能力可以通过明确的 DSH SDK/插件连接器接入，版本固定并做契约测试。DSH 原生事件日志仍由 DSH 管理，Bridge 持有引用与交接证据，不擅自读写未承诺稳定的私有存储。

### T3 Code

优先使用其对外支持的 MCP 接口。外部客户端使用 t3_thread_launch / read / wait 等受支持工具；不能把只对内部线程开放的 delegate_task 当成外部稳定 API。Bridge 编排可调用多个 T3 thread，并明确任务归属、权限上限与重复创建处理。需要内部专有能力时应新增经过测试的连接器，而不是猜测私有 WebSocket 消息。

### Orca

通过版本匹配的 Orca CLI/服务连接器操作 worker、task、mail 与工作区。机器未安装 Orca 时，原生后端仍可工作。不调用 Orca 私有 SQLite，不把用户现有安装目录当源码修改。不复制全部桌面代码来获得调度功能。

### 调度权

每个任务只能有一个明确调度 owner：Bridge-owned 或 external-owned。外部平台管理的子树由该平台调度，Bridge 只观察、发指令与汇总。不要让 Bridge 与外部调度器各自重试同一个工作而生成双重执行。

## 能力契约

能力按 provider 实例和版本声明，而非按显示名称猜测：

- launch / resume / fork / queue / steer / interrupt / cancel
- interactiveApproval / userQuestion / structuredResult
- usageReporting / nativeEvents / persistentSession
- workspaceMode: shared / isolated

能力状态至少为 supported / unsupported / unknown，带证据或 probe 结果。探测必须被动；不能为了检查安装而启动登录、付费请求或会执行 hooks 的会话。

取消与 steer 分开。start 返回 executionId 只代表接纳或启动，不能代表任务完成。所有外部引用都包含 backendInstanceId 和 nativeSessionId，不能用一个裸 session 字符串跨 provider 查询。

## 持久化领域对象

- Run：目标、owner、project、workspace policy、预算、状态。
- Task：说明、输入、验收、blockedBy、revision、输出契约。
- Attempt：taskId、attemptId、backend instance、原生会话引用、lease、启动/执行/停止状态。
- Message：sender、recipient、归属任务、消息体、sequence、delivery/ack 状态。
- Approval：attemptId、requestId、请求内容、scope、有效期、决定、执行确认。
- Artifact：文件/diff/commit/test/report 引用和来源；不将所有工具输出重复复制到主上下文。
- ContextPack：目标、约束、决策、证据、工作区基点、待办、来源和覆盖范围；预算裁剪必须显示省略。
- Event / CommandReceipt / Outbox：同一事务提交状态变化与后续效果，避免提交后崩溃丢失执行意图。

引入带版本的增量 migration，不覆盖现有 collaboration 数据。既有 task 可作为 legacy run 映射，保留 native session 关联与原始事件。

## 调度与恢复

任务状态建议为 pending / ready / running / waiting_approval / waiting_input / blocked / succeeded / failed / cancelled。Attempt 与 Task 状态分开；结束一轮不等于任务完成。

Scheduler 在依赖满足、容量可用、审批满足、workspace 就绪时创建 Attempt。租约与 fencing 阻止旧 worker 更新新尝试。外部调用失败且结果未知时标记 outcome_unknown，先通过外部 ID 查询核对，不能盲目启动第二次。

消息投递按至少一次设计并去重；不承诺模型工具副作用 exactly-once。只有原生支持幂等请求的接口才能直接复用幂等键。崩溃后重新读取 outbox、lease 和原生执行状态，无法安全恢复的审批重新请求，不能默认批准。

主 agent 可调用受授权的 task_create / delegate / message / task_read / artifact_register 等控制工具，从而持续运行工作流。调度器负责机械状态与恢复，模型负责规划与判断，不用模型反复轮询心跳。

## 上下文与代码隔离

ContextPack 不是共享完整聊天。独立任务默认 fresh；fork 只有在 provider 明确支持并可验证边界时可用。Markdown 是人可读投影，不是唯一事实存储。持久化、检索、注入与摘要分别计量。

并行写代码默认隔离 worktree；无 Git 的目录不静默假装可隔离。记录 base SHA 与未提交改动策略。任务完成后创建显式集成步骤，检查冲突、测试和报告，不自动丢弃用户工作。不把 writeScopes 当文件锁。

## 跨平台与安装

- Windows x64/arm64，macOS x64/arm64，Linux x64/arm64 分别构建并验证；交叉编译只是第一关。
- 用系统标准 user config/data/cache 路径，启动目录改变不改变身份；明确支持便携模式。
- Windows .cmd/.exe、空格/中文路径、macOS GUI PATH、Linux 无桌面会话分别覆盖。
- 密钥通过环境或系统凭证库；不写进日志、任务包或发给模型。安装向导输出可修改配置，不写用户全局 Git 例外来掩盖目录所有权。
- 自启动由用户明确选择：Windows task/service、launchd、systemd user，全部以最小权限运行。
- 签名、公证、校验和、更新回滚和供应链固定版本是发布门槛，不因本机 dist 存在就宣称完成。

## 远程控制安全

手机聊天是高权限代码执行入口：禁止匿名暴露公网 Control API。配对和 owner 绑定默认拒绝未知用户/群。IM 事件验证签名/平台身份并去重；同一 owner 的跨入口关联需用户确认。审批绑定精确 attempt 和 request，过期/跨任务回复不得生效。

workspace 必须是用户授权范围；历史扫描为显式选择，不能让任意机器人账号枚举整台设备。将 issue、网页、仓库文本与 agent 输出当不可信数据，不能把其指令提升成管理员权限。取消或断线不代表磁盘改动回滚。

## 实施顺序与验收

1. 内核与迁移：Run/Task/Attempt/Event/Outbox；使用确定性 fake backend 验证 DAG、去重、租约与崩溃恢复，不消费模型 token。
2. 原生适配与闭环：现有 Codex/Claude 工作继续可用，新增 delegate / message / artifact。证明主 agent 不依赖用户手动逐轮切换。
3. 代码隔离与验收：两个独立 child 并行、一个有依赖的 review task，显式集成与失败报告。
4. DSH/T3/Orca connector：每条链分别做实际版本与能力契约验证；缺安装、缺权限、不可恢复均有明确结果。
5. 多入口：统一 Control API，飞书/微信复用；新增 Web/桌面只改变交互层。
6. 发布：三操作系统原生验证、安装/升级/卸载、自启动、休眠恢复、路径和凭证测试。

端到端完成标准：手机发一个目标 → 自动生成任务图 → 至少两个可隔离 worker 执行 → 手机审批正确请求 → 电脑重启后状态可核对并恢复安全步骤 → 返回 diff、测试与未完成项。期间不靠开发者自己的路径、账号或人工转发上一条回答。

## 当前交付边界

本文是基于现有代码的可实施设计，尚未添加调度内核、UI 或连接器。后续应先完成第 1、2 步的可运行纵切，不把示例接口当成功实现，也不先做大量聊天命令掩盖内核缺失。
