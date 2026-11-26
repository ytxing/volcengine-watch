# Volcengine 网关用量接口实测

_本文记录 `volcengine` 提供商（蓝区火山 APIG 网关）的 `/v1/usage/*` 查询接口。实测日期：2026-11-24，全部请求直接打到当前网关，密钥只从 `VOLCENGINE_API_KEY` 读取。接口实现来自开源项目 BlueRegionUsage，本文把源码路由表与实际响应逐项核对过。_

## 范围与结论

- 用量接口是网关在 key-auth 之后转发给 VeFaaS 函数的一条独立路由，只暴露**当前 Key 所属消费者**的聚合数据。
- 可用端点共 8 个：`summary`、`daily`、`daily-credit`、`hourly`、`hourly-credit`、`by-model`、`by-provider`、`performance`。全部只支持 GET。
- 数据源是 Prometheus（VMP）里的分钟级聚合指标，所以只有 token、请求数、TTFT 这类计数，**没有逐请求明细、没有余额、没有配额**。仓库 Roadmap 里 `/v1/quota`、`/v1/announcements` 尚未实现，实测均为 404。
- 时间窗口都是相对"现在"的固定档位，不能指定任意起止日期；所有"日"按 UTC+8 切分，没有 `tz` 参数。
- 响应里的 `credit` 是服务端按「模型目录价 × 厂商折扣 × 分类 token」算好的金额，客户端不需要自己乘系数。

## 鉴权与错误

请求头：`Authorization: Bearer $VOLCENGINE_API_KEY`。

| 场景 | 实测结果 |
|---|---|
| 正确 Key | 200，JSON |
| 错误 Key / 无 Key | 401，纯文本 `Consumer authentication failed.` |
| Key 有效但被限制 | 按项目文档为 403（本次未复现） |
| 未知路径 | 404，`{"error":{"message":"not found","type":"invalid_request_error","code":"not_found"}}` |
| 参数越界 | 400，`{"error":{"message":"days 必须在 1..31 之间","type":"invalid_request_error","code":"invalid_days"}}` |
| 后端函数超时 | 500，`{"error_code":"function_dial_timeout","error_message":"dial function timeout","request_id":"..."}` |

用 POST 打 `/v1/usage` 返回 501 和 Python `http.server` 的 HTML 错误页，说明该路径背后是普通 HTTP 服务且只实现了 GET。

## 端点总览

Base：`https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1`

| 端点 | 参数 | 返回 |
|---|---|---|
| `/usage/summary` | `window` 或 `period`：`today`/`week`/`month`，默认 `today` | 窗口总量 + 上一窗口对比 |
| `/usage/daily` | `days`：1..31，默认 7 | 逐日 token/请求数，含 `complete` 标记 |
| `/usage/daily-credit` | `days`：1..31，默认 7 | 与 `daily` 同日期序列的逐日 Credit |
| `/usage/hourly` | `hours`：1..72；默认今日 00:00 到当前小时 | 逐小时桶，缺失小时补零 |
| `/usage/hourly-credit` | `hours`：1..72 | 与 `hourly` 同 `ts` 序列的逐时 Credit |
| `/usage/by-model` | `window`：`today`/`week`/`month` | 按模型聚合，含逐日明细和 Credit |
| `/usage/by-provider` | `window`：`today`/`week`/`month` | 按厂商（中文名）聚合 |
| `/usage/performance` | `hours`：1..744，`group_by`：`model`/`provider` | TTFT 均值与样本分钟数 |

实测中被忽略的参数：`date`、`from`、`to`、`start`、`end`、`tz`、`days`（传给 `by-model` 时）。带上去不报错，但结果不变。`by-model` 传 `window=7d` 会返回 400，提示只能是 `today`、`week`、`month`。

## 响应形状

### summary

```json
{
  "object": "usage_summary",
  "date": "2026-11-24",
  "timezone": "Asia/Shanghai",
  "consumer": "<consumer-id>",
  "data": {
    "req_tokens": <N>,
    "rsp_tokens": <N>,
    "total_tokens": <N>,
    "cached_tokens": <N>,
    "cache_hit_rate": <ratio>,
    "request_count": <N>
  },
  "compare": {
    "window": "yesterday",
    "req_tokens": <N>,
    "rsp_tokens": <N>,
    "cached_tokens": <N>,
    "request_count": <N>
  },
  "as_of": <unix-ts>,
  "data_freshness_sec": 60
}
```

`compare.window` 随窗口变化：`today` 对 `yesterday`，`week` 对 `prev_week`，`month` 对 `prev_month`。`date` 始终是当天，即使传 `?date=2026-11-23` 也不变。`as_of` 是 Unix 秒。

### daily / daily-credit

```json
{
  "object": "list",
  "timezone": "Asia/Shanghai",
  "retention_days": 31,
  "data": [
    {"date": "2026-11-23", "req_tokens": <N>, "rsp_tokens": <N>,
     "cached_tokens": <N>, "cache_hit_rate": <ratio>,
     "request_count": <N>, "complete": true},
    {"date": "2026-11-24", "req_tokens": <N>, "rsp_tokens": <N>,
     "cached_tokens": <N>, "cache_hit_rate": <ratio>,
     "request_count": <N>, "complete": false}
  ]
}
```

`daily-credit` 的 `data` 只有 `{date, credit}`：无流量或无生效价目的日期为 `null`，例如：

```json
{"object":"list","timezone":"Asia/Shanghai","retention_days":31,
 "data":[{"date":"2026-11-22","credit":null},
         {"date":"2026-11-23","credit":<amount>},
         {"date":"2026-11-24","credit":<amount>}]}
```

`days=31` 时最早只能回到 2026-10-25，保留期之外没有数据。

### hourly / hourly-credit

```json
{"object":"list","hours":<N>,"timezone":"Asia/Shanghai",
 "data":[{"ts":<unix-ts>,"req_tokens":<N>,"rsp_tokens":<N>,
          "cached_tokens":<N>,"request_count":<N>,"complete":false}]}
```

- 不传 `hours`：从今日 00:00 到当前小时整点，逐桶补零，`hours` 字段回显桶数。
- 传 `hours=N`：最近 N 个整点桶滚动窗口。
- 当前小时那一桶 `complete=false`。
- `hourly-credit` 同 `ts` 序列；空桶是 `0.0`，有流量但无可计价分组是 `null`。

### by-model

```json
{
  "object": "list",
  "window": "today",
  "data": [{
    "model": "deepseek-v4.1-flash",
    "req_tokens": <N>,
    "rsp_tokens": <N>,
    "cached_tokens": <N>,
    "total_tokens": <N>,
    "request_count": <N>,
    "share": <ratio>,
    "daily": [{"date": "2026-11-24", "req_tokens": <N>,
               "rsp_tokens": <N>, "cached_tokens": <N>,
               "total_tokens": <N>, "credit": <amount>}],
    "credit": <amount>,
    "credit_breakdown": {"input": <amount>, "cached": <amount>, "output": <amount>}
  }]
}
```

`share` 是该模型占窗口总 token 的比例。`credit` 与 `credit_breakdown` 可能为 `null`（目录外模型、缺折扣、厂商归属未知），`daily[].credit` 按日分别计量，跨价格调整日会分段。

### by-provider

```json
{"object":"list","window":"today","data":[
  {"provider":"火山","req_tokens":<N>,"rsp_tokens":<N>,
   "cached_tokens":<N>,"total_tokens":<N>,
   "request_count":<N>,"share":<ratio>},
  {"provider":"智谱","req_tokens":<N>,"rsp_tokens":<N>,
   "cached_tokens":<N>,"total_tokens":<N>,
   "request_count":<N>,"share":<ratio>}
]}
```

`provider` 直接是中文厂商名（火山、智谱、百炼、百度、腾讯、稀宇），不需要再映射。

### performance

```json
{"object":"list","hours":24,"data":[
  {"model":"deepseek-v4.1-flash","ttft_avg_ms":<ms>,"samples_min":<N>},
  {"provider":"火山","ttft_avg_ms":<ms>,"samples_min":<N>}
]}
```

- 默认 `hours=24&group_by=model`；`group_by=provider` 时字段名换成 `provider`。
- `ttft_avg_ms` 是按分钟等权平均，不是按请求加权；`samples_min` 是参与平均的分钟样本数。
- 源码注明 `tpot_avg_ms` 目前全为 0，接口也没有下发。

## 计量口径

- `req_tokens` 是输入总量，**包含缓存命中部分**；未命中输入 = `req_tokens - cached_tokens`。
- `total_tokens = req_tokens + rsp_tokens`。
- `cache_hit_rate = cached_tokens / req_tokens`，保留 4 位；该窗口无请求时为 `null`。
- Credit 单价单位是 Credit/百万 token，按模型目录价分 input/cached/output 三档，再乘厂商折扣。源码里注明 1 Credit = 1 元。
- 用量来自网关访问日志经日志服务每分钟聚合写入 VMP，`data_freshness_sec` 为 60。刚发出的请求通常要等几十秒才计入。
- 函数自身有默认 60 秒结果缓存，偶发响应头出现 `x-cache: HIT`；`Cache-Control: no-store`，CORS 允许 `*`。

## 实测延迟

同一时段串行各请求一次（已过冷启动），各端点均为亚秒级响应；`days=31` 这类大窗口首次请求略慢，随后命中函数缓存后变快。具体耗时数值不写入本文。探测期间出现过偶发 500 `function_dial_timeout`，重试即恢复，客户端应做重试。本次请求没有触发 429；网关侧限流策略未知。

## 与本地 OpenCode 数据的差异

OpenCode 自己的 SQLite（本地数据路径已省略，`session_message.data` 表）也记录每次 assistant 消息的 `tokens` 与 `model.providerID`，可以离线按 provider 聚合：

```sql
select json_extract(data,'$.model.providerID') as provider,
       sum(json_extract(data,'$.tokens.input')) as input,
       sum(json_extract(data,'$.tokens.cache.read')) as cache_read,
       sum(json_extract(data,'$.tokens.output')) as output
from session_message
where type='assistant'
  and time_created >= strftime('%s','now','start of day','-8 hours')*1000
group by provider;
```

同一时段同一 Key，网关 summary 与本机 OpenCode 记录的请求数和 token 量都对不上，因为同一个 Key 还被 Claude Code、Pi 和别的机器使用；网关口径覆盖整个消费者，本地库只覆盖本机 OpenCode。具体用量数值不写入本文，要核对必须限定同一来源。

另外 OpenCode 里 `cost` 字段对这套网关是 0，不能拿来算钱；金额只能取 `credit`。

## 已知限制

- 没有逐请求/逐会话明细，无法回答"哪次请求花了多少"。
- 没有账户余额、配额、限流余量；这些需要管理级凭证或控制台。
- 没有任意时间范围；历史最长 31 天（`performance` 744 小时），小时级最长 72 小时。
- 时区固定 UTC+8，不能按其他时区切日。
- 模型名是网关内部名（`deepseek-v4.1-flash`），和 `/v1/models` 的带厂商前缀 id（`volcengine/deepseek-v4.1-flash`）不完全一致。
- 后端是单函数，偶发 500/超时；没有版本化 schema 或 OpenAPI。

## 复测脚本

```bash
BASE="https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1"
for p in "usage/summary?window=today" "usage/daily?days=7" \
         "usage/daily-credit?days=7" "usage/hourly?hours=24" \
         "usage/hourly-credit?hours=24" "usage/by-model?window=today" \
         "usage/by-provider?window=today" "usage/performance?hours=24"; do
  echo "== $p"
  curl -sS -m 30 -H "Authorization: Bearer $VOLCENGINE_API_KEY" "$BASE/$p" | python3 -m json.tool | head -30
done
```

## 来源

- BlueRegionUsage 源码与接口文档：`https://gitcode.com/solcao/BlueRegionUsage`，本地读取的 HEAD 为 `a4cf2e7`（2026-11-16）。路由表和字段语义以 `functions/ops/vefaas_ops.py` 顶部 docstring 与实现为准。
- 本文响应样例来自 2026-11-24（UTC+8）对当前网关的直接请求，消费者 ID 已泛化、示例数值已替换为占位符；数值只代表当时窗口的结构，之后会继续增长。
