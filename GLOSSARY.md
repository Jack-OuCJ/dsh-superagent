# SuperAgent 会话

工单、派工和授权等既有术语见[领域模型](docs/001-domain.md)。这里记录独立运行版本新增的术语。

## 术语

**会话后端**

承载主 Session 或 Worker 的编程助手。主 Session 和 Worker 可以使用不同的会话后端。

**角色运行配置**

为一个角色选定的会话后端、模型和思考强度的组合。

**本地 Source**

接收本机会话手动投递的 Source，投递者是部署者本人，其 Trigger 一律视为直接请求。
_避免_：manual Source、收件箱
