# volc-credit

OpenCode 插件，把火山引擎网关的 credit 用量显示在 TUI 上，并在接近套餐封禁阈值时保护请求。

## 功能

### credit 可视化

- 输入栏状态槽 `prompt.footer.status` 显示日、周、月三个窗口的 credit 使用百分比，按剩余额度从绿到黄到红变色。
- 侧栏 `sidebar.content` 显示三个窗口的具体用量与上限、当前 session 按模型拆分的 credit、以及每个模型的 credit 与 TTFT（取最近一小时或一天的样本）。

### 锁

- 全局锁：点击侧栏的锁图标后拒绝所有火山引擎请求。
- 临时解锁：自动保护触发时可临时放行一段时间（默认 10 分钟），用 `+` / `-` 调整时长。
- 逐模型锁：锁住某个模型后，它的请求由低一档的可用模型承接；侧栏用 `*` 标出作为回退目标的模型。

### 更新

- 用量每 15 分钟刷新；网关超时则保留上一次读数。
- 请求保护的读数每 30 秒刷新，超过 2 分钟视为过期并等待刷新。
- 模型 credit 每天更新一次，写入模型名（形如 `GLM 5.3 (1.52)`）供模型选择器显示；每小时检查一次，变化后重载模型列表。

## 安装

1. 把本目录复制到 OpenCode 配置目录下的 `tui-plugins/volc-credit/`。
2. 在 OpenCode 配置的 `plugins` 数组中加入该目录路径。
3. 在环境中提供 `VOLCENGINE_API_KEY`。
4. 若修改了 `src/tui.tsx`，在该目录执行 `npm install && npm run build` 重新生成 `dist/tui.js`。

## 配置

插件选项通过 OpenCode 的插件配置传入：

| 选项 | 默认 | 说明 |
|---|---|---|
| `margin` | 30 | 距离封禁阈值多少 credit 时开始拦截请求 |
| `labels` | true | 是否把 credit 写进模型名 |

源码顶部有几处环境特定常量，启用前需按自己的环境核对。`server.ts` 与 `src/tui.tsx` 中成对的常量（`BASE`、`MARGIN`、窗口阈值、状态目录）必须保持一致。密钥从环境变量 `VOLCENGINE_API_KEY` 读取；如需从文件加载，设置 `VOLCENGINE_KEY_FILE` 指向密钥文件。仓库不含任何密钥值或固定密钥路径。

## 文件

| 文件 | 作用 |
|---|---|
| `server.ts` | 服务端入口。请求拦截、锁判定、模型回退、credit 写入模型名、定时更新。 |
| `src/tui.tsx` | TUI 入口源码。footer 百分比条、侧栏面板、锁按钮与 TTFT 展示。 |
| `dist/tui.js` | 由 `src/tui.tsx` 构建出的产物，OpenCode 加载它渲染 TUI。 |
| `tui.ts` | TUI 入口 shim，供 OpenCode 的本地目录解析使用。 |
| `build.mjs` | 用 Solid JSX 转换和 TypeScript preset 生成 `dist/tui.js`。 |
| `package.json` / `package-lock.json` | 依赖与构建脚本。 |
