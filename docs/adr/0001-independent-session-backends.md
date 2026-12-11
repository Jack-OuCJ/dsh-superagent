# 主 Session 与 Worker 独立选择会话后端

现有版本依赖 DeepSeek Harness 创建会话。第一版改造须支持在未安装 DSH 的机器上运行，使只有 Codex 订阅的用户也能使用主 Session 和 Worker。

配置文件分别声明主 Session 和 Worker 使用的命令行工具、模型与思考强度。每个工具由对应适配器验证其可用性，并按该工具支持的方式启动会话。
