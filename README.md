# volcengine-watch

火山引擎网关的实测记录与配套 OpenCode 插件。

## 目录

- `docs/volcengine-api-capabilities.md`：API 能力实测。覆盖鉴权、模型列表、聊天补全、流式输出、工具调用、图片输入、推理档位、渠道路由和价目表。
- `docs/volcengine-usage-api.md`：用量接口实测。覆盖 8 个 `/v1/usage/*` 端点的参数、响应结构、计量口径与已知限制。
- `plugin/volc-credit/`：OpenCode 插件。提供 credit 可视化、请求保护锁和定时更新，详见该目录下的 README。

## 脱敏说明

两份文档中的实际观测数值（token 用量、credit 金额、请求数、延迟）和本地配置路径已替换为占位符或删除；示例响应保留字段结构与占位符，便于对照接口形状。密钥只以 `VOLCENGINE_API_KEY` 环境变量名出现，不含任何密钥值。

网关地址和来源仓库链接按原样保留，便于按原环境复现。文档末尾的来源章节记录了原始数据出处与观测日期。

## 使用

文档可直接阅读。插件按 `plugin/volc-credit/README.md` 的说明安装到 OpenCode 配置目录；源码中的环境特定常量（网关地址、套餐阈值、密钥读取方式、状态目录）需按自己的环境核对后再启用。
