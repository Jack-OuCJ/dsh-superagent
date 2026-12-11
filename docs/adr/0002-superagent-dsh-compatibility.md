# 由 Superagent 适配 DSH 子代理生命周期

Superagent 通过 DSH 的现有接口适配 `0.2.3-alpha.3`。本次修复范围限于 Superagent 插件，部署使用现有 DSH 构建。

Worker 交接给人时，旧的本地、嵌套和外部子代理都要停止，涵盖仍在启动的子代理。留给人验收的 Worker 后台服务要继续运行。后续消息到来时，同一个 Worker Session 必须能继续工作并创建子代理。

子代理的入口和交互保留在 DSH 的 Worker 会话面板。Superagent 管理独立的子代理树，通过会话面板的扩展接口展示这些子代理，并用 DSH 记录的真实父级打开子会话。
