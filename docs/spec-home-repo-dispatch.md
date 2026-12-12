# Home Repo 派单与多仓库执行

决策见 [ADR 0003](adr/0003-home-repo-dispatch-via-superagent.md)。Home Repo 指 `~/Projects/home-repo`，其规则、术语表和仓库索引（`repos/README.md`）是本规格的外部约定。

## Problem Statement

部署者想在任意 DSH 会话中整理需求，再交给 superagent 执行。现在 Ticket 只能来自 GitHub 或飞书的 Trigger，主 Session 的职责被限定为部署所在的单一仓库。一个需求常常涉及多个仓库，或者没有 Git 的本地目录。执行层只能在一个 GitHub 仓库开 PR，GitHub Source 也只监听一个仓库。

## Solution

分三个切片交付。每个切片单独合并，完成后都能端到端使用。

- **A. 本地派单**：新增本地 Source 和投递端点。Home Repo 的 `dispatch-ticket` 技能经用户确认后投递 Trigger，主 Session 必须为其路由出 Ticket。
- **B. 多仓库执行**：主 Session 路由时给出 Ticket 涉及的仓库。Home Repo 的 prepare 脚本据此建 Workspace。PR 按“仓库 + 分支”归属；Ticket 的全部 PR 关闭后，Ticket 结束。
- **C. 多仓库监听**：GitHub Source 监听面板中勾选的多个仓库，候选为当前 GitHub 账号可推送的仓库。

## User Stories

1. 作为部署者，我希望在任意会话中手动调用技能派单，不必切到主 Session。
2. 作为部署者，我希望需求描述不清时，有 AI 帮我澄清并起草，确认后才投递。
3. 作为部署者，我希望投递后立即拿到 Trigger 编号；结果和待处理事项出现在主 Session 和面板，发起会话关闭也不受影响。
4. 作为部署者，我希望主 Session 不忽略我直接下达的任务，只路由或追问。
5. 作为部署者，我希望一个 Ticket 可以同时修改多个仓库，所有 worktree 集中在一个 Workspace 中，方便我用 VS Code 一次查看。
6. 作为部署者，我希望 Worker 在每个有远程地址的仓库各开一个 PR，全部关闭后 Ticket 才结束。
7. 作为部署者，我希望没有 Git 的本地目录被直接修改，同一时间只有一个 Ticket 修改它。
8. 作为部署者，我希望在面板勾选要监听的 GitHub 仓库，未勾选的仓库不产生 Trigger。

## Implementation Decisions

### A. 本地派单

- 新增 Source kind `local`。Trigger 带 `human: true` 和 `addressed: 'direct'`，actor 为 `{ source: 'local', id: 'owner' }`。默认 Source Policy 的 `allowed` 包含 `owner`，因此按 explicit 请求处理。
- 新增 `POST /orchestrator/api/triggers`，沿用现有 API 的本机鉴权（Host、`x-orchestrator-request: 1`、同源 Origin）。
  - 请求体 `{ title: string, body: string }`：`title` 去除首尾空白后为 1–200 字；`body` 为 Markdown，1–20000 字。
  - 成功返回 `202 { trigger_id }`；本地 Source 未启用或参数非法时，返回 4xx 和错误说明。
  - 每次投递是一个新的 Thread。
- 本地 Source 的 Channel 把 ack、answer、result、attention 投递到主 Session，面板照常显示。投递按消息 id 保证幂等。
- 主 Session 提示词：
  - 职责范围从“部署所在仓库”改为“Home Repo 仓库索引中的项目”；
  - 来自本地 Source 的请求只能 accept（新建或并入已有 Ticket），或用 `human_action` 追问，不能 ignore。
- 已有的 GitHub 和飞书行为不变。

### B. 多仓库执行

- 路由结果新增 `repositories`：一组仓库索引中的名称，可以为空。主 Session 从 Home Repo 仓库索引解析名称和本地路径。
- 准备 Workspace 时，prepare 命令额外获得环境变量 `DSH_SUPERAGENT_TICKET_FILE`。它指向一个 JSON 文件，包含 `name`、`ticket`、`title`、`assignment` 和 `repositories: [{ name, path }]`。原有的 `DSH_SUPERAGENT_DIR`、`NAME`、`TICKET` 保留，另有 `DSH_SUPERAGENT_BRANCH` 给出 Ticket 的分支。
- Home Repo 的 `scripts/prepare-workspace.sh` 按 `repositories` 处理每个仓库，并生成 `TICKET.md` 和 `<name>.code-workspace`：
  - **有远程地址的 Git 仓库**：fetch 后从 `origin/<默认分支>` 创建 worktree `<dir>/<repo>`，分支为 `DSH_SUPERAGENT_BRANCH`；
  - **没有远程地址的 Git 仓库**：从本地默认分支创建 worktree；
  - **没有 Git 的目录**：不建 worktree，只在 `TICKET.md` 中列出原路径。
- 新 Ticket 分支：主 Session 按任务内容独立填写 `branch`，格式为 `<type>/<short-description>`，例如 `feat/model-selector-search`。各仓库使用同一个分支，不附加 Ticket ID。类型和描述规则见[执行说明](003-execution.md#ticket-branches)。
- 分支冲突：若已有 Ticket 占用该分支，或分支末段与其目录名相同，执行器从 `-2` 起尝试数字后缀。已结束的 Ticket 也参与检查。旧 Ticket 恢复时沿用原分支。
- Workspace 路径仍为 `work/<YYYYMMDD>/<英文短名>-<Ticket ID 前 12 位>`。分支不参与生成路径、工单标题或会话短标题。
- PR 归属：Worker 账号开出的 PR，只要所在仓库在授权列表中，且分支等于 Ticket 记下的分支，就归属于对应 Ticket。分支最后一段等于带 ID 的 `<name>` 时也归属，兼容旧 Ticket 的 `agent/<name>` 分支。Ticket 的全部 PR 关闭后结束。
- 同一时间只允许一个未结束的 Ticket 修改某个本地目录。主 Session 路由时检查冲突，有冲突就排队或追问。

### C. 多仓库监听

- GitHub Source 配置中的单个仓库改为 `repositories: string[]`。面板列出账号可推送的仓库供勾选，默认不勾选。
- Thread key 和地址带上 `owner/repo`；旧的 `github:<number>` 记录按原配置仓库迁移。
- 启动检查逐个仓库检查 push 权限，失败的仓库单独报告，不影响其他仓库。

## Testing Decisions

- **A**：
  - 端点：覆盖鉴权、参数校验和 202 返回，投递后能在 Trigger 列表中看到；
  - 策略：本地 Trigger 判定为 explicit；
  - Channel：投递到主 Session，并且幂等；
  - 验收：从非主 Session 运行 `dispatch-ticket` 投递一个单仓库任务，Worker 开出 PR。
- **B**：
  - 用临时 Git 仓库（含有远程、无远程两种）和一个无 Git 目录运行 prepare 脚本，检查 worktree、分支、`TICKET.md` 和 `.code-workspace`；
  - PR 归属与 Ticket 结束覆盖两个仓库各一个 PR，以及只关闭其中一个的情况。
- **C**：配置迁移、多仓库通知过滤、Thread key 不冲突、启动检查对部分失败的处理。

## Out of Scope

- DSH 核心改动。
- 新增 Worker 角色预设（角色定义在 Home Repo 的 `worker-roles` 技能中）。
- GitHub Enterprise。
- 合并 PR。

## Further Notes

- 本插件在 DSH 进程中设置 `GIT_CONFIG_GLOBAL` 和 `PATH`，非 Worker 会话也会受影响。这是已有问题，单独处理。
