# Collaboration Kernel — 第一阶段

这是独立 Go 模块，尚未接入 overlay 的聊天 session。现有 Bridge 二进制的行为没有改变。

## 已实现

- SQLite 中的 Run、Task、依赖、Attempt、命令回执、事件与 outbox。
- 完整 DAG 事务提交，拒绝环、缺失依赖、重复 task ID。
- 同幂等键同内容返回已有 Run，不同内容返回冲突。
- 容量限制和依赖就绪检查；独立 fake worker 并发执行。
- 领取 outbox 在外部执行前落盘，完成回报校验 attempt / fence。
- 同一结果重复完成是幂等的；过期执行恢复为 outcome_unknown 并递增 fence。
- unknown 不自动重放，并占用容量；宁可等待核对，也不重复触发外部副作用。

## 运行

需要 Go 1.26+。在 kernel 目录：

```sh
go test -v ./...
go run ./cmd/kernel-demo -db /absolute/path/to/demo.sqlite
```

Windows 示例：`go run ./cmd/kernel-demo -db C:/your-data/demo.sqlite`。

Demo 使用固定幂等键，同一数据库重复执行不会创建第二个示例 Run。全部输出明确标记为模拟证据，不调用模型，不修改项目文件。

## 当前限制（不得用于生产调度）

- Tick 为有界的一轮执行，不是后台 daemon。每次成功完成显式返回的 backend 任务后，下一 Tick 才推进依赖。
- 当前 Backend 只有 Execute seam；没有真实 provider、审批、取消 API、usage、原生会话核对或 worktree 管理。
- Claim 的演示 lease 为一分钟，未实现 heartbeat。长任务需要扩展续租与超时策略后才能接真实 agent。
- 数据库容量按库全局统计；未知 outcome 需未来核对 API 解除，不提供盲目重试按钮。
- 尚无失败依赖传播、Run 聚合状态、owner/workspace 授权和 Control HTTP/MCP API。
- store 初始化是 v1 新库 schema，没有迁移既有 collaboration 数据，也不触碰其数据库。后续必须实现严格版本升级与未来版本拒绝。
- 不声称跨进程多个 scheduler 可同时使用；目前验证的是单 Store / 单 scheduler，worker 并发。
- SQLite 依赖固定版本并有 go.sum；不是模型输出即可信任的执行器。

## 验证

Windows 本机四项测试通过：DAG/receipt、过期恢复防重放、环拒绝无残留、双 worker barrier 并发。demo 使用真实 SQLite 执行两轮，三个模拟 task 全部 succeeded。Linux/macOS 交叉编译的结果另见实际执行反馈，不能当作这两个系统的原生运行验证。

## 下一实施切片

先补 schema 迁移、续租/核对、结构化失败与依赖阻塞；再将 Backend 适配到 cc-connect core.AgentSession，审批与事件贯穿 Attempt。随后接共享服务 API 与模型可调用的委派接口，最后接手机入口。禁止直接将并行 writer 放进同一代码目录来冒充 worktree 隔离。
