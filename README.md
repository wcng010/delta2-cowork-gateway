# Delta2 Cowork Gateway

将 Delta2 的 OpenAI Chat Completions 请求转换为 ACP v1 请求，委派给 Tuanjie Codely CLI 执行，并将结果转换为标准 JSON 或 SSE 流式回复。

Node.js 22+，无第三方 npm 依赖。本项目是独立集成工具，不属于 Delta 或 Tuanjie 官方产品。

## 工作原理

```text
Delta2 / OpenAI-compatible client
          │ HTTP Chat Completions
          ▼
    Cowork Gateway
          │ ACP v1 / stdio
          ▼
     Codely CLI ──► its configured model provider
          │
          └──────► configured project / optional editor integration
```

网关固定访问服务端配置的一个工程目录。每次 HTTP 请求启动独立 Codely 进程和 ACP 会话，将文本历史作为带角色标签的上下文传入；任务结束后清理进程。默认串行执行，工作目录忙时返回 429。

## 功能

- OpenAI-compatible `GET /v1/models` 与 `POST /v1/chat/completions`。
- 普通 JSON 回复和 SSE 流式文本回复。
- Delta2 历史工具消息的上下文转换，不重新执行历史工具调用。
- Bearer Token 认证、请求大小限制、输出字节限制与执行超时。
- 默认拒绝 ACP 权限请求；可选独立手动审批接口。
- HTTP 断开及显式取消时发送 ACP 取消并清理 CLI 进程。
- 只记录运行状态和工具调用标识，不记录提示词、回复、密钥、工具参数或 CLI stderr。

## 环境要求

- Node.js 22 或更高版本。
- 已安装并配置好的 Codely CLI，且支持 `--experimental-acp`。
- 一个允许 Codely 访问的现有工程目录。

参数基线为 Codely CLI `1.0.0-rc.54`。其他版本请先检查 `codely --help`；CLI 参数可能变化，尤其是协作模式和审批模式。

## 快速开始

在克隆后的仓库目录执行：

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

编辑 `.env`：

1. 将生成的随机密钥填入 `GATEWAY_API_KEY`。
2. 将 `WORKSPACE` 改为真实存在的工程绝对路径。模板中的路径仅为占位符。
3. 检查 `CODELY_COMMAND` 和 `CODELY_ARGS_JSON` 是否匹配当前 CLI。

```bash
codely --version
codely --help
npm run check:acp
npm start
```

不需要 `npm install`。看到 `Cowork gateway listening on ...` 才表示服务已启动；保持终端运行。当前版本不会自动安装后台服务。

`check:acp` 仅检查 ACP 初始化握手，不调用模型，不能证明认证、模型或编辑器连接可用。

### Delta2 配置

| 配置 | 值 |
|---|---|
| API 类型 | OpenAI Chat Completions |
| Base URL | `http://127.0.0.1:8787/v1` |
| API Key | 自己在 `.env` 中生成的网关密钥 |
| Model ID | `tuanjie-cowork` |
| Thinking Options | 留空 |
| Parallel Tool Calls | 关闭 |
| Interleaved Reasoning | 关闭 |

可使用 Fetch Models。Base URL 不需要追加 `/chat/completions`。

Delta2 如果自动附带工具定义，在 `.env` 中设置并重启：

```dotenv
DELTA_TOOLS_POLICY=ignore
```

该模式丢弃 Delta2 工具定义，将历史 `tool_calls` / `function_call` 及工具结果转换为上下文。它不调用 Delta2 工具，也不返回原生 `tool_calls`。历史工具结果作为未验证的外部数据处理。

### 底层模型 API 格式

Delta2 到网关的 API 格式，与 Codely 到模型服务的 API 格式相互独立。

如果报错 `This model requires the Anthropic Messages API`，在 `CODELY_ARGS_JSON` 的数组中追加：

```json
"--wire-api", "messages"
```

修改后的完整示例：

```dotenv
CODELY_ARGS_JSON=["--experimental-acp","--approval-mode","plan","--path-policy","strict","--telemetry=false","--no-upm","--agents=false","--wire-api","messages"]
```

如已有 `--wire-api`，替换原值，避免重复配置。只对要求该格式的模型启用；Delta2 仍选择 OpenAI Chat Completions。上游地址、模型凭证和账户登录由 Codely 的本地配置管理，不需要写入此仓库。

## API

除 `/healthz` 外，所有接口需要 `Authorization: Bearer <gateway-key>`。

| 接口 | 用途 |
|---|---|
| `GET /healthz` | 网关进程存活检查，不代表模型就绪 |
| `GET /v1/models` | 模型路由列表 |
| `POST /v1/chat/completions` | 文本任务，支持 `stream:true` |
| `GET /v1/runs` | 活动运行及待处理审批 |
| `GET /v1/runs/{runId}` | 单次运行状态 |
| `GET /v1/runs/{runId}/permissions` | 待处理权限请求 |
| `POST /v1/runs/{runId}/permissions/{permissionId}` | 提交 Agent 实际提供的 `optionId` |
| `POST /v1/runs/{runId}/cancel` | 取消运行 |

运行 ID 位于 `X-Run-Id` 响应头中。运行及审批记录仅保存在内存，进程清理后删除。

本机请求示例，先在当前终端安全设置环境变量 `COWORK_GATEWAY_KEY`：

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $COWORK_GATEWAY_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"tuanjie-cowork","stream":true,"messages":[{"role":"user","content":"只回复 OK，不使用工具，不访问或修改文件。"}]}'
```

SSE 成功结束时发送带 `finish_reason` 的终止 chunk，随后发送 `[DONE]`。流开始后的错误通过 `data: {"error":...}` 返回，随后 `[DONE]`，不会伪造成功结果。

## 权限与部署

默认 `PERMISSION_POLICY=deny`。设置为 `manual` 后，可通过上面的审批 API 处理权限请求；超时默认拒绝，仅接受单次授权或单次拒绝。

默认 CLI 参数使用 plan 模式和严格路径策略。它们是 Agent 策略，不是操作系统级只读沙箱；CLI 仍可能写入会话缓存或计划文件。手动审批也不保证每个文件写入都会触发权限请求。需要强隔离时，请配置独立系统账户、容器或虚拟机权限。

- 默认只监听本机回环地址。跨机器部署请使用受控网络和 HTTPS 反向代理。
- 同一网关密钥代表同一个信任边界，不支持多租户权限隔离。
- 不要提交 `.env`、真实模型地址、账户配置、日志、项目内容或凭证文件。
- 多项目可分别部署网关实例，使用不同工程目录和密钥。
- 默认不连接 Unity / Tuanjie 编辑器。需要时另行配置 Bridge、CLI 执行模式和访问权限，并调整 `--no-upm`。

## 兼容性与限制

- 这是任务委派网关，不是完整模型协议或 Delta2 工具执行桥。
- 只支持文本；不支持图像、音频、文件、结构化输出、强制工具调用或多个候选回复。
- system/developer 角色作为上下文标签传入，不等同于原生高优先级系统提示词。
- 每次请求创建新 ACP 会话；不保留 CLI 内部状态，工程文件的变更仍会留在工作目录。
- 不计算或伪造 token usage；`max_tokens` 等不会转为 CLI 的严格 token 预算。网关按输出字节和时间限额控制执行。
- temperature、top_p、seed、reasoning 等生成参数不会传入 CLI；stop 序列和非文本 response_format 会明确报错。
- 没有幂等去重或自动任务重试。执行失败可能已产生部分副作用，请检查后再重试。
- POSIX 使用进程组清理；Windows 只清理直接子进程。编辑器独立后台任务可能需要额外取消。
- Agent 回合完成不等于编译、测试或业务验收通过。

## 测试

```bash
npm test
```

27 项测试通过，覆盖 HTTP/SSE、鉴权、工具历史转换、审批、取消、超时、崩溃、UTF-8 分片、密钥隔离与错误提示。测试使用模拟 ACP 子进程，不需要账户或真实模型密钥。

Codely CLI `1.0.0-rc.54` 已通过真实 ACP v1 握手和一次无工具模型回复验证。Unity / Tuanjie 编辑器操作仍需单独联调。

## 参考

- [Codely 命令行参数](https://codely-docs.tuanjie.cn/features-introduction/command-line-arguments/)
- [ACP v1 传输](https://agentclientprotocol.com/protocol/v1/transports)
- [ACP 初始化](https://agentclientprotocol.com/protocol/v1/initialization)
- [ACP 工具与权限](https://agentclientprotocol.com/protocol/v1/tool-calls)
