# Volcengine API 能力实测记录

_Operations_Blue/config 中的火山网关，实测日期：2026-11-23，2026-11-26 复测在用模型的推理档位、图片输入和输出上限。本文记录当前密钥对应网关的观测结果，不把模型名称或通用厂商能力当作该网关的保证。_

---

## 范围与结论

当前网关地址为 `https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1`，鉴权方式为 `Authorization: Bearer ...`。密钥只从 `VOLCENGINE_API_KEY` 环境变量读取；本文不包含密钥。网关来源配置见 Operations_Blue/config 仓库的 OpenCode 配置和调试命令。[^1]

**已实测**：密钥鉴权及 `/models` 可用；聊天补全、SSE 流式输出和函数工具调用可用；`qwen3.7-plus` 接受一张 PNG 图片并正确识别颜色，且支持通过 `enable_thinking` 开关推理；JSON object 输出也返回成功。2026-11-26 复测了 8 个在用模型的 `reasoning_effort` 档位、图片输入和配置中的输出上限；`/v1/models` 当前返回 31 个 ID。

**未能确认**：推理档位的质量差异（只确认了参数接受、拒绝和 reasoning token 统计），以及最大输出上限、音频、视频、图像生成等能力。上下文长度原先无法从接口取得，2026-11-24 的官方价目表已给出（见「官方价目表」一节）；网关的 `/v1/models` 仍不返回这些元数据。Pi 当前显示的 `128K` 上下文和 `16.4K` 最大输出是 Pi 对未声明字段采用的默认值，不能据此认定为网关模型的实际限制。

## 请求链路

下图是本次测试覆盖的请求路径。API 能力测试只覆盖标注的代表模型，不等于 31 个模型都经过相同测试。

```mermaid
sequenceDiagram
    accTitle: Volcengine API probe flow
    accDescr: Pi-compatible client loads the API key from the environment, queries the model list, then sends text, image, tool, streaming, and reasoning-control probes to the chat completions endpoint.

    participant Client as Client / probe script
    participant Env as VOLCENGINE_API_KEY
    participant Gateway as Volcengine gateway
    participant Model as Selected model

    Client->>Env: Read key from local environment
    Env-->>Client: Return credential
    Client->>Gateway: GET /v1/models
    Gateway-->>Client: 200 and 31 model IDs
    Client->>Gateway: POST /v1/chat/completions
    Gateway->>Model: Route model request
    Model-->>Gateway: Text, tool call, or multimodal result
    Gateway-->>Client: JSON response or SSE stream
```

## 接口与鉴权

| 项目 | 实测结果 | 说明 |
|---|---|---|
| Base URL | 可用 | `https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1` |
| 鉴权 | HTTP 200 | `Authorization: Bearer $VOLCENGINE_API_KEY` |
| `GET /v1/models` | HTTP 200 | 返回 31 个模型 ID、名称和 `credit` 字段 |
| `GET /v1/models/{id}` | HTTP 404 | 未发现可查单模型元数据的路由 |
| `/openapi.json`、`/v1/openapi.json`、`/docs` | HTTP 404 | 这些常见文档路径未提供 schema |
| `POST /v1/chat/completions` | HTTP 200 | 文本对话实测成功，返回兼容 Chat Completions 的响应结构 |
| `POST /v1/chat/completions` + `stream: true` | HTTP 200 | Content-Type 为 `text/event-stream`，返回 SSE 数据块 |

请求样例不包含密钥值：

```bash
curl -sS \
  -H "Authorization: Bearer $VOLCENGINE_API_KEY" \
  'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1/models'
```

## 已实测能力

| 能力 | 测试模型 | 结果与证据 | 结论边界 |
|---|---|---|---|
| 普通文本输入/输出 | `deepseek-v4-flash` | 小型请求返回 HTTP 200 和 `OK` | 至少该模型可用；列表中的其他模型未逐一发起对话请求 |
| 流式输出 | `qwen3.7-plus` | HTTP 200，SSE `text/event-stream`，收到 `chat.completion.chunk` | 已验证传输格式；未逐模型测试流式兼容性 |
| 函数工具调用 | `deepseek-v4-flash` | 强制调用 `report_status`，返回一个 `tool_call`，finish reason 为 `tool_calls` | 证明该模型可返回 OpenAI 风格工具调用；未测试 Pi 的完整多轮工具执行，也未逐模型验证 |
| JSON object | `qwen3.7-plus` | `response_format: {"type":"json_object"}` 返回 HTTP 200，内容为 JSON object | 仅测试该模型和该格式；没有验证 JSON Schema / strict 模式 |
| 图片输入 | `qwen3.7-plus` | 32×32 红色 PNG 以 `image_url` data URL 传入，HTTP 200，回答 `Red`；usage 报告 image tokens（数值已泛化） | 至少该模型支持图片输入。1×1 PNG 返回 HTTP 400，错误提示宽高需大于 10；这是该次模型请求的尺寸约束，不应外推到所有模型 |
| 推理开关 | `qwen3.7-plus` | 同一短提示下 `enable_thinking:false` 只返回少量 completion token；`true` 返回较多 completion token，其中大部分是 reasoning token（具体数值已泛化） | 观察到开关对推理行为有效；不是 low/medium/high 多档强度证明 |
| `reasoning_effort` 档位 | 2026-11-26 的 8 个在用模型 | 非始终思考模型在 `none` 时 reasoning tokens 为 0，高档位产生非零 reasoning；GLM 5.3 Flash 和 GLM 5.4 只接受 `low/high/max`，其余值返回 400 | 只证明档位被接受或拒绝，以及 reasoning token 计数变化；不证明推理质量按档位递增。详见「在用模型推理档位复测」 |
| 运行时推理 token 统计 | `deepseek-v4-flash`、`qwen3.7-plus` | 返回 `completion_tokens_details.reasoning_tokens` | 能观察计数；不代表 API 公布了上下文预算或可调强度范围 |
| 输出模态 | 上述模型 | 本次请求均返回文本或工具调用 | 未发现图片生成端点或输出图像能力的证据 |
| 音频、视频 | 未测试 | `/models` 没有模态字段；本次未提交音频/视频输入 | 状态未知，不能宣称支持或不支持 |

### 推理档位异常记录

对 `deepseek-v4-flash` 分别发送 `reasoning_effort` 为 `low`、`medium`、`high`：

- `low` 响应标识为 `deepseek-v4-flash-ga-260731`，finish reason 为 `stop`。
- `medium` 响应标识为 `deepseek-v4.1-flash-1017`，finish reason 为 `length`，本次 `max_tokens` 设为 24，completion usage 达到该上限。
- `high` 响应标识为 `deepseek-v4-flash-ga-260731`，finish reason 为 `stop`。

响应标识发生变化，说明网关存在模型路由/别名行为；目前没有证据解释其原因。即使三档都返回 HTTP 200，也不能证明强度参数被稳定应用。Qwen 的实测则支持 `enable_thinking` 开/关，但没有证明其支持多档 effort。

## 当前可见模型

以下为 2026-11-26 查询 `/v1/models` 得到的完整 31 个 ID。`credit` 是接口原样返回的数值；网关没有给出单位、计价公式或它是否对应一次请求，因此这里仅记录字段，不换算费用。列表可用性不等于每个模型都已通过实际推理请求验证。

| 模型 ID | API 返回名称 | `credit` |
|---|---|---:|
| `deepseek-v4-flash` | DeepSeek V4 Flash | 0.33 |
| `volcengine/deepseek-v4.1-flash` | DeepSeek V4.1 Flash (Volcengine 261017) | 0.15 |
| `baidu/deepseek-v4.1-flash` | DeepSeek V4.1 Flash (Baidu) | 0.20 |
| `dashscope/deepseek-v4.1-flash` | DeepSeek V4.1 Flash (DashScope) | 0.46 |
| `tencent/deepseek-v4.1-flash` | DeepSeek V4.1 Flash (Tencent) | 0.15 |
| `deepseek-v4-pro` | DeepSeek V4 Pro | 0.99 |
| `doubao-seed-2.1-pro` | Doubao Seed 2.1 Pro | 1.85 |
| `glm-5.2` | GLM 5.2 | 1.46 |
| `glm-5.3-flash` | GLM 5.3 Flash | 0.22 |
| `dashscope/glm-5.3` | DashScope GLM 5.3 | 1.55 |
| `volcengine/glm-5.3` | Volcengine GLM 5.3 | 1.52 |
| `baidu/glm-5.3` | Baidu GLM 5.3 | 1.70 |
| `tencent/glm-5.3` | Tencent GLM 5.3 | 1.63 |
| `hy3` | Hy3 | 0.75 |
| `hy4` | Hy4 | 0.70 |
| `hy4-flash` | Hy4 Flash | 0.06 |
| `kimi-k2.7-code` | Kimi K2.7 Code | 1.94 |
| `kimi-k3` | Kimi K3 | 4.51 |
| `tencent/kimi-k3` | Kimi K3 (Tencent) | 5.12 |
| `dashscope/kimi-k3.1-pro` | Kimi K3.1 Pro (DashScope) | 2.88 |
| `baidu/kimi-k3.1-pro` | Kimi K3.1 Pro (Baidu) | 2.34 |
| `moonshot/kimi-k3.1-pro` | Kimi K3.1 Pro (Moonshot) | 3.60 |
| `MiniMax-M3` | MiniMax-M3 | 1.47 |
| `MiniMax-M3.1-Flash` | MiniMax M3.1 Flash | 0.24 |
| `qwen3.7-max` | Qwen3.7-Max | 2.64 |
| `qwen3.7-plus` | Qwen3.7-Plus | 0.59 |
| `qwen3.8-flash` | Qwen3.8-Flash | 0.19 |
| `qwen3.8-max` | Qwen3.8-Max | 2.84 |
| `qwen4-max` | Qwen4-Max | 1.86 |
| `zhipu/glm-5.3` | Zhipu GLM 5.3 | 1.90 |
| `zhipu/glm-5.4` | Zhipu GLM 5.4 | 2.02 |

## 官方价目表（2026-11-24）

来源为网关官方价目表的截图（2026-11-24 读取）。列定义：大模型 / 路由厂商 / 对应模型 id / Credit 系数（每百万 Token 消耗点数）/ 上下文长度 / 支持多模态 / 额外支持 Responses 协议 / 额外支持 Anthropic 协议 / 备注。

| 大模型 | 路由 | 模型 id | Credit 系数 | 上下文 | 多模态 | Responses | Anthropic | 备注 |
|---|---|---|---:|---|---|---|---|---|
| DeepSeek V4 Flash | 自动（多家） | `deepseek-v4-flash` | 0.33 | 1M | N | Y | N | 已更新到 0731 正式版 |
| DeepSeek V4 Pro | 自动（多家） | `deepseek-v4-pro` | 0.99 | 1M | N | Y | N | 已更新到 0813 正式版 |
| DeepSeek V4.1 Flash | 百度 | `baidu/deepseek-v4.1-flash` | 0.22 | 1M | Y | N | N | 已更新到 1017 版本 |
| DeepSeek V4.1 Flash | 百炼 | `dashscope/deepseek-v4.1-flash` | 0.46 | 1M | Y | N | N | 已更新到 1017 版本 |
| DeepSeek V4.1 Flash | 火山 | `volcengine/deepseek-v4.1-flash` | 0.15 | 1M | Y | Y | Y | 已更新到 1017 版本 |
| DeepSeek V4.1 Flash | 腾讯 | `tencent/deepseek-v4.1-flash` | 0.15 | 1M | Y | N | N | 已更新到 1017 版本；11.18 刷新为最新 Credit 系数 |
| Doubao Seed 2.1 Pro | 火山 | `doubao-seed-2.1-pro` | 1.85 | 256k | Y | Y | N | |
| GLM 5.2 | 自动（多家） | `glm-5.2` | 1.46 | 1M | N | Y | Y | |
| GLM 5.3 | 百度 | `baidu/glm-5.3` | 1.70 | 1M | N | N | N | 11.3 刷新为最新 Credit 系数 |
| GLM 5.3 | 百炼 | `dashscope/glm-5.3` | 1.55 | 1M | N | N | N | 11.3 刷新为最新 Credit 系数 |
| GLM 5.3 | 火山 | `volcengine/glm-5.3` | 1.52 | 1M | N | N | N | 11.3 刷新为最新 Credit 系数 |
| GLM 5.3 | 腾讯 | `tencent/glm-5.3` | 1.63 | 1M | N | N | N | 11.3 刷新为最新 Credit 系数 |
| GLM 5.3 | 智谱 | `zhipu/glm-5.3` | 1.90 | 1M | N | N | Y | 11.18 刷新为最新 Credit 系数 |
| GLM 5.3 Flash | 自动 | `glm-5.3-flash` | 0.22 | 1M | Y | Y | Y | 8 月 27 日 0Day 上线 |
| GLM 5.4 | 百度、百炼、火山、腾讯、智谱 | 上架中 | | 1M | | | | 计划改为列出所有厂商，默认只提供 chat 协议 |
| Hy3 | 腾讯 | `hy3` | 0.75 | 256k | N | N | N | |
| Hy4 | 腾讯 | `hy4` | 0.70 | 1M | Y | N | Y | 11.19 新上架，限时折扣至 12.31 |
| Hy4-Flash | 腾讯 | `hy4-flash` | 0.06 | 1M | Y | N | Y | 11.19 新上架，限时折扣至 11.30 |
| Kimi K2.7 Code | 自动 | `kimi-k2.7-code` | 1.94 | 256k | Y | N | N | |
| Kimi K3 | 自动 | `kimi-k3` | 4.51 | 1M | Y | N | N | 9.14 上架 |
| Kimi K3 | 腾讯 | `tencent/kimi-k3` | 5.12 | 1M | Y | N | N | 上架备用厂商 |
| Kimi K3.1 Pro | 百度 | `baidu/kimi-k3.1-pro` | 2.34 | 1M | Y | N | N | 11.16 上架 |
| Kimi K3.1 Pro | 百炼 | `dashscope/kimi-k3.1-pro` | 2.88 | 1M | Y | N | N | 11.9 上架 |
| Kimi K3.1 Pro | 月之暗面 | 上架中 | | | | | | |
| MiniMax M3 | 稀宇 | `MiniMax-M3` | 1.47 | 1M | Y | N | N | |
| MiniMax M3.1 Flash | 稀宇 | `MiniMax-M3.1-Flash` | 0.24 | 1M | Y | N | N | 11.9 上架 |
| Qwen3.7-Max | 百炼 | `qwen3.7-max` | 2.64 | 1M | N | Y | Y | |
| Qwen3.7-Plus | 百炼 | `qwen3.7-plus` | 0.59 | 1M | Y | Y | Y | |
| Qwen3.8-Flash | 百炼 | `qwen3.8-flash` | 0.19 | 1M | Y | Y | Y | |
| Qwen3.8-Max | 百炼 | `qwen3.8-max` | 2.84 | 1M | Y | Y | Y | 9.3 上线 |
| Qwen4-Max | 百炼 | `qwen4-max` | 1.86 | 1M | Y | Y | Y | 11.19 上架 |

价目表与接口列表的判断：

- 两份数据不完全同步。价目表比 `/v1/models` 多出 `kimi-k2.7-code`、`hy4`、`hy4-flash`、`MiniMax-M3.1-Flash`、`qwen3.8-flash`、`qwen3.8-max`、`qwen4-max` 等条目；`baidu/deepseek-v4.1-flash` 在表里是 0.22，接口返回 0.20。
- 同一模型多渠道价差明显：DeepSeek V4.1 Flash 的火山和腾讯路由同为 0.15，百炼 0.46 最贵；Kimi K3.1 Pro 百度 2.34、百炼 2.88。
- 多模态和协议能力按路由区分。GLM 5.3 所有路由都标 N（纯文本），只有智谱路由额外支持 Anthropic 协议；GLM 5.3 Flash、Kimi K3/K3.1 Pro、DeepSeek V4.1 Flash 标 Y。
- 上下文以 1M 为主；256k 的只有 Doubao Seed 2.1 Pro、Hy3 和 Kimi K2.7 Code。
- 表里没有最大输出 token；2026-11-24 实测对四个在用模型发送 `max_tokens` 131072（GLM）、262144（Kimi）、393216（DeepSeek）均返回 HTTP 200，说明这些值不会被直接拒绝，但不证明模型能完整生成到这个长度；2026-11-26 对 GLM 5.4、Hy4、Hy4 Flash、Qwen4-Max 的配置值也做了同样确认。

## 裸模型名路由（2026-11-24 实测）

网关接受 `/v1/models` 中不存在的裸模型名并自行选择后端：

| 请求 `model` | HTTP | 响应 `model` |
|---|---|---|
| `deepseek-v4.1-flash` | 200 | `deepseek-v4-1-flash-261017` |
| `kimi-k3.1-pro` | 200 | `kimi-k3.1-pro` |
| `glm-5.3` | 200 | `glm-5-3-260814` |

裸名落到哪条渠道由网关决定，可能随价格、可用性或上架状态变化；需要固定渠道时仍应使用带前缀的 id。

## 多模态实测（2026-11-24）

测试图为一 760×300 PNG，白底黑字，用点阵画出四位数 `7391`；另有一张纯色 `#0080FF` 图。每个模型都先发一次相同问题但不带图片，作为 `prompt_tokens` 基线。

| 模型 | 数字图结果 | 纯色图结果 | 带图 `prompt_tokens`（无图基线） | 结论 |
|---|---|---|---:|---|
| `glm-5.3` | 200，回答「图像数据被截断，无法读取」 | 200，同样声称无法读取 | `<N>（<N>）` | 网关收下图片，但模型不能识别，按纯文本使用 |
| `glm-5.3-flash` | 正确读出 `7391` | 正确回答 `Blue` | `<N>（<N>）` | 支持图片 |
| `kimi-k3.1-pro` | 正确读出 `7391` | 正确回答 `Blue` | `<N>（<N>）` | 支持图片，usage 报告 `image_tokens`（数值已泛化） |
| `deepseek-v4.1-flash` | 正确读出 `7391`（`reasoning_effort: none`） | 正确回答 `White` | `<N>（<N>）` | 支持图片 |

- 结论与价目表的「多模态」列一致：GLM 5.3 五个渠道全标 N，其余三个标 Y。
- `glm-5.3` 带图请求仍返回 HTTP 200，只有回答内容暴露问题；仅凭状态码会把纯文本模型误判为支持图片。
- `deepseek-v4.1-flash` 默认推理较激进：同一张数字图在 `max_tokens: 2500` 时全部用于 reasoning，没有正文；`reasoning_effort: none` 后很快返回正确答案。需要短答案时显式关闭推理更可靠。

## 截图中六条渠道路由的对比实测

2026-11-23 对六个 ID 分别发送相同的短文本、32×32 红色 PNG、`reasoning_effort: high` 请求和强制函数调用请求。测试使用同一网关密钥，最多 4 个并发请求；表中延迟是单次观测，因并发、模型负载和网络情况不能作为稳定速度排名。图片测试确认的是识别这一张 PNG，不代表支持所有图片格式、尺寸或视觉任务。

| 请求模型 ID | 文本 | 图片识别 | `reasoning_effort: high` 请求 | 函数调用 | 观测延迟（文本 / 图片 / 工具） | 响应 `model` |
|---|---|---|---|---|---|---|
| `dashscope/kimi-k3.1-pro` | 成功，`OK` | 成功，`Red` | HTTP 200，返回 `OK` | 返回 1 个 tool call；finish reason 为 `length`，工具参数可能受 64-token 输出上限截断 | `<t> / <t> / <t>` | `kimi-k3.1-pro` |
| `baidu/kimi-k3.1-pro` | 成功，`OK` | 成功，`Red` | HTTP 200，返回 `OK` | 返回 1 个 tool call | `<t> / <t> / <t>` | `qianfan-vl-v1.1` |
| `volcengine/deepseek-v4.1-flash` | 成功，`OK` | 成功，`Red` | HTTP 200，返回 `OK` | 返回 1 个 tool call | `<t> / <t> / <t>` | `deepseek-v4-1-flash-261017` |
| `baidu/deepseek-v4.1-flash` | 成功，`OK` | 请求 HTTP 200，但在 64 个 completion tokens 用尽时结束，没有回答正文 | HTTP 200，返回 `OK` | 返回 1 个 tool call | `<t> / <t> / <t>` | `deepseek-v4.1-flash-1017` |
| `dashscope/deepseek-v4.1-flash` | 成功，`OK` | 成功，`Red` | HTTP 200，返回 `OK` | 返回 1 个 tool call | `<t> / <t> / <t>` | `deepseek-v4.1-flash-1017` |
| `tencent/deepseek-v4.1-flash` | 成功，`OK` | 请求 HTTP 200，但在 64 个 completion tokens 用尽时结束，没有回答正文 | HTTP 200，返回 `OK` | 返回 1 个 tool call | `<t> / <t> / <t>` | `deepseek-v4.1-flash-1017` |

### 对比结论

- 六条路由的文本请求、`reasoning_effort: high` 请求和工具调用探针均返回 HTTP 200；工具调用都返回了一个函数调用结构。工具参数是否完整仍应在更高输出预算下单独检查。
- Kimi 两条路由及火山、百炼 DeepSeek 路由成功识别测试 PNG。百度和腾讯 DeepSeek 的图片请求虽然 HTTP 200，但输出预算耗尽，没有给出可用答案；因此不把它们记作图片识别通过。
- Kimi 的 `dashscope` 与 `baidu` 路由返回不同的 `model` 名称；DeepSeek 四条 route 也分别返回火山标识或 `deepseek-v4.1-flash-1017`。所以这些 route 并非从响应证据上看完全相同的后端。
- `reasoning_effort: high` 被请求接受，但本次提示太简单，不能测出 high 是否改变推理强度。usage 里部分后端报告了 reasoning token，报告形式也不同；不能据此确认 effort 档位语义一致。
- 这批小请求不能确认上下文上限、最大输出上限、费用/credit 单位、限流或稳定延迟。原始 `credit` 值仍以 `/v1/models` 表为准，单位未知。

## 推理强度各档实测

2026-11-23 对已选的两个 Pi 路由分别以同一概率题测试 `reasoning_effort`：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。每个请求均 HTTP 200、finish reason 为 `stop`，并给出正确结果 `3/10`；没有因输出 token 上限截断。`none` 的 usage 报告 0 reasoning tokens；其他档位均报告了非零 reasoning tokens。具体 token 数随路由和档位不同，但同一档位的 token 量不总是单调递增。

| Pi thinking 档位 | 发送给 API 的 `reasoning_effort` | DeepSeek 火山路由 | Kimi 百炼路由 |
|---|---|---|---|
| `off` | `none` | HTTP 200，0 reasoning tokens | HTTP 200，0 reasoning tokens |
| `minimal` | `minimal` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |
| `low` | `low` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |
| `medium` | `medium` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |
| `high` | `high` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |
| `xhigh` | `xhigh` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |
| `max` | `max` | HTTP 200，`<n>` reasoning tokens | HTTP 200，`<n>` reasoning tokens |

本测试支持这两个路由接受七种映射，并观察到 `off` 与推理 token 统计为零相符。它**不证明**模型质量、推理深度会严格按档位递增；单次小题不能建立性能/质量排序。基于参数接受性和这次的 token 统计，Pi 已为这两个模型配置以上映射。

## 在用模型推理档位复测（2026-11-26）

对 OpenCode 当前启用的 8 个模型逐档发送 `reasoning_effort`。请求只要求一个极短回答，因此下表的“可用档位”表示网关接受或拒绝该参数值，“思考行为”来自 `none` 与高档位的 reasoning token 对比；它不衡量推理质量。

| 模型 | 实际请求 id | 可用 `reasoning_effort` | `none` 时仍有 reasoning | 图片输入 | 输出上限 |
|---|---|---|---|---:|---:|
| GLM 5.3 | `glm-5.3` | 七档均被接受，OpenCode 只列 `low/high/max` | 是，始终思考 | 否 | 131072 |
| GLM 5.3 Flash | `glm-5.3-flash` | `low/high/max`，其余值 400 | 是，始终思考 | 是 | 131072 |
| GLM 5.4 | `zhipu/glm-5.4` | `low/high/max`，其余值 400 | 是，始终思考 | 否 | 131072 |
| Kimi K3.1 Pro | `kimi-k3.1-pro` | 七档 | 否 | 是 | 262144 |
| DeepSeek V4.1 Flash | `deepseek-v4.1-flash` | 七档 | 否 | 是 | 393216 |
| Hy4 | `hy4` | 七档 | 否 | 是 | 65536 |
| Hy4 Flash | `hy4-flash` | 七档 | 否 | 是 | 65536 |
| Qwen4-Max | `qwen4-max` | 七档，另接受 `off` | 否 | 是 | 262144 |

- GLM 5.3 接受全部七档，但 `none` 也产生 reasoning，属于“始终思考”，因此 OpenCode 配置只保留有意义的 `low/high/max`。
- GLM 5.3 Flash 和 GLM 5.4 拒绝 `none/minimal/medium/xhigh`，报错明确要求 `low`、`high` 或 `max`。
- 图片测试使用 32×32 红色 PNG，询问 “What color is this image?”。回答 `Red` 的记为支持；GLM 5.4 虽然返回 200，但回答“没有看到图片”，因此配置为纯文本输入。GLM 5.3 的读图失败见 2026-11-24 的多模态实测。
- 输出上限测试只发一个短请求并带上配置中的 `max_tokens`，确认网关不直接拒绝该值，不代表模型能生成到该长度。
- 15 个历史日期 ID（如 `deepseek-v4-1-flash-261017`、`glm-5-3-flash-260828`）返回 404；`doubao-seed-evolving` 是唯一仍可用的日期 ID。网关现在只提供裸名和带路由前缀的别名，因此 OpenCode 配置中这些日期条目保持 `disabled`，没有可写入的推理能力。

## 上下文与限制

网关的模型列表和已测试的发现路径都不返回 `context_window`、`max_output_tokens`、视觉 token 上限等元数据；上下文长度来自 2026-11-24 的官方价目表截图（见上）。按该表，DeepSeek V4/V4.1、GLM 5.2/5.3/5.3 Flash、Kimi K3/K3.1 Pro、Hy4、MiniMax、Qwen 系列均为 1M，Doubao Seed 2.1 Pro、Hy3、Kimi K2.7 Code 为 256k。实测请求输入只有几百 token，没有做长上下文边界压测，因为这会发送大量输入并产生费用。

最大输出 token 仍无官方数字。2026-11-24 对当时在用的四个模型发送 `max_tokens` 131072（GLM 5.3 / 5.3 Flash）、262144（Kimi K3.1 Pro）、393216（DeepSeek V4.1 Flash）；2026-11-26 又对 GLM 5.4（131072）、Hy4 / Hy4 Flash（65536）、Qwen4-Max（262144）发送了配置值。全部返回 HTTP 200 并正常结束，说明网关不直接拒绝这些上限；这不等于模型能生成到该长度。Pi 显示的 `128K / 16.4K` 是客户端默认值，不能当作服务端能力。

OpenCode 配置（本地路径已省略）当前启用 8 个模型，`context` 均为 1M 量级，`output` 分别为 131072（GLM 5.3、GLM 5.3 Flash、GLM 5.4）、262144（Kimi K3.1 Pro、Qwen4-Max）、393216（DeepSeek V4.1 Flash）、65536（Hy4、Hy4 Flash）。这些值是客户端预算，网关仍可能更早截断。输入能力按实测配置：GLM 5.3 和 GLM 5.4 为纯文本，其余为文本加图片。推理档位按「在用模型推理档位复测」配置；15 个历史日期 ID 因 404 保持 `disabled`，没有写入推理能力。

本次没有验证以下项目：

- 各模型最大输出 token 数
- 各模型图片支持的实际边界（图片数量、尺寸、格式上限）；已确认 GLM 5.3 和 GLM 5.4 不能读图，其余六个在用模型能读一张小尺寸点阵/纯色图
- 音频、视频、批量、嵌入、重排、图像生成等接口
- 并发、速率限制、超时、重试和配额耗尽行为
- 31 个模型逐一发起普通聊天是否都成功

## Pi 配置现状与建议

Pi 配置（本地路径已省略）中，提供商 ID 为 `volcengine`，密钥引用 `$VOLCENGINE_API_KEY`；密钥值不写入本文，只从环境变量读取。Pi 文档允许模型元数据声明 `contextWindow`、`maxTokens`、`input`、`reasoning` 和 thinking 映射。[^2]

根据上文已通过的路由探针，`volcengine/deepseek-v4.1-flash` 和 `dashscope/kimi-k3.1-pro` 已在 Pi 中标记支持文本/图片输入及推理，并配置七档 thinking 映射。各档位参数均成功返回并给出正确测试答案；这确认接口接受映射，不代表档位所代表的推理质量严格递增。Pi 的上下文和最大输出仍是默认值；价目表给出的 1M 上下文可以显式写入，但那是厂商声明，不是经压测确认的边界。

## 复测方法

重新查询模型列表不会调用推理模型：

```bash
curl -sS \
  -H "Authorization: Bearer $VOLCENGINE_API_KEY" \
  'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1/models'
```

测试长上下文前应先确认计费与预算。不要把未经测量的 Pi 默认值当作上限，也不要在生产请求中直接发送极长上下文来探测边界。

## 来源

[^1]: [Operations_Blue/config](https://gitcode.com/Operations_Blue/config)（本地读取的 `opencode.json` 与 `curl_key调试命令.txt`；仓库 HEAD：`e2d54c4`）。
[^2]: Pi 1.6.0 本地文档：模型字段和 compatible endpoint 配置说明（文档路径已省略）。

实测结论来自对当前配置端点的直接请求，观测日期为 2026-11-23，推理档位、在用模型图片输入和输出上限在 2026-11-26 复测；上下文、路由和协议能力补充自 2026-11-24 的官方价目表截图。网关模型、路由、费率和限制可能变化；复测 `/v1/models`、核对最新价目表并执行对应探针后再更新本文。
