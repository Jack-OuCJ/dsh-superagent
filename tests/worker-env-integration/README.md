# Worker 环境跨仓测试

这个入口在同一 DSH 进程内检查普通 Session 和 Worker 的命令身份。它不随单仓 `pnpm test` 运行，也不需要登录账号。

## 运行条件

- 在 macOS 或 Linux 上使用 DSH 源码要求的 Node.js 版本。实测版本为 Node.js 24.22.3 和 Git 2.50.1。
- 两仓分别安装锁定的依赖。默认从插件仓库旁的 `../deepseek-harness` 加载 DSH。其他位置用 `HARNESS_ROOT` 指定源码根目录。
- DSH 需要支持执行环境策略。若持久化时报缺少 `system.node`，在 DSH 仓库运行 `pnpm run build:native-system`。
- 测试需要系统 Bash 和 Git。`/usr/bin` 和 `/bin` 不能有 `lark-cli`，否则无法验证命令缺失。

## 运行与判定

在插件仓库根目录运行。脚本通过 DSH 的 `tsx/esm` 解析同一份宿主源码。默认检查插件源码；末尾加 `lib` 则检查已构建的插件。

```sh
node tests/worker-env-integration/run.mjs check
```

退出码应为 `0`。任一断言失败或超时都会让检查失败。测试结束时，启动器清理本轮临时目录。

| 场景 | 预期结果 |
| --- | --- |
| 普通 Session 和子 Agent | 使用个人入口，能读取专属测试文档。进入 Worker 目录不改变身份。 |
| 同宿主并发 | 两个 Ticket 分别使用自己的分支。两轮交换启动和结束顺序，Worker 始终使用机器人。 |
| 准备脚本和委派 | 示例项目构建和测试通过。ACP 进程返回正确身份，不支持环境策略的后端拒绝启动。 |
| 交接和恢复 | 旧子 Agent 停止，验收任务仍能响应。恢复的嵌套 Session 无需先加载父会话。 |
| 异常和重载 | 伪造参数无法覆盖身份。配置失效时 Worker 命令不启动，原生 CLI 缺失时普通命令返回 `127`。 |

测试使用真实的 Cordis Loader 和 DSH 工具执行链。本地 Source 通过内存中的请求接收派单。桌面会话控制器适配器调用 DSH 创建持久化 Session。模型和账号命令使用离线替身，ACP 使用 DSH 自带的测试服务。测试不启动 Web 服务。

## 旧版对照

将 `OLD_LIB` 指向插件 `c8c56ae` 构建生成的 `lib` 目录。只使用可信的本地构建物。

```sh
node tests/worker-env-integration/run.mjs baseline "${OLD_LIB:?}"
node tests/worker-env-integration/run.mjs check "${OLD_LIB:?}"
```

第一条命令应退出 `0`。它检查未加载插件时的个人身份和旧版 Worker 能力，并要求复现普通 Session 误用机器人。第二条命令按隔离要求检查同一构建物，应在普通 Session 身份断言处退出 `1`。
