# 个人派单在 Superagent 上扩展，不另建轻量调度

个人使用时，需求从 Home Repo（`~/Projects/home-repo`）出发，可能涉及多个仓库。我们选择扩展 Superagent，没有另写一套调度：新增本地 Source，让任意会话通过手动调用的派单技能投递 Trigger；执行层支持一个 Ticket 涉及多个仓库并开多个 PR；GitHub Source 改为监听多个勾选的仓库。这样，状态机、面板、并发控制、结构化汇报和 PR 跟随都只维护一套。

## 考虑过的方案

- **Home Repo 内的轻量调度**：主会话用 `open_session` 起执行会话，任务状态记在 `work/<name>/TASK.md`，不提供面板。改起来快，但要重写 Superagent 已有的 Ticket 状态、等人处理和 PR 结束判定，而且两套机制会同时写 `work/`。
- **Superagent 新增全局 DSH 工具来投递**：所有会话（包括 Worker 及其子代理）的工具列表都会出现该工具，模型可能自行调用，Worker 也可能递归派单。最终选择本地 HTTP 端点，由技能中的脚本调用。

## 影响

- 多仓库会改动原本按单仓库设计的位置：Thread key、PR 归属、启动检查、环境变量、Source 设置界面和主会话提示词。今后合并上游时，这些位置会持续产生冲突。
- 仓库的用途和本地路径以 Home Repo 的 `repos/README.md` 为准；Superagent 配置只保存 GitHub 授权和监听哪些仓库。
- 本地 Source 投递的 Trigger 带人工、直接指令标记，发起人是本人，因此主会话只能路由或追问，不能忽略。
