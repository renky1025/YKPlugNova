# Gemini & ChatGPT MCP Bridge

通过本地 WebSocket 桥接 Chrome Manifest V3 扩展与 Node.js / TypeScript MCP Server，让支持 MCP（`stdio`）的客户端直接向已登录的 `https://gemini.google.com/` 与 `https://chatgpt.com/` 网页端发送提示词并获取完整回复。

![Popup](/assets/gemini-mcp-bridge.png)

## 整体架构

```text
MCP Client (Antigravity / Claude / Cursor / Codex 等)
   │  MCP JSON-RPC (stdio)
   ▼
mcp-server (Node.js / TypeScript)
   │  WebSocket (ws://127.0.0.1:8085)
   ▼
extension/background.js (MV3 Service Worker，心跳保活 + 断线重连)
   │  chrome.tabs.sendMessage / chrome.runtime.sendMessage
   ▼
extension/content.js (注入 gemini.google.com 与 chatgpt.com)
   │  定位输入框 → 触发 input → 点击发送 → MutationObserver 监听回复
   ▼
网页端回复 (提取 Markdown / 纯文本回传)
```

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `extension/manifest.json` | Chrome MV3 配置，声明 `alarms`、`storage`、`tabs`、`scripting` 及 Gemini / ChatGPT 域名权限 |
| `extension/background.js` | Service Worker，维持 `127.0.0.1:8085` WebSocket 连接、20s 心跳保活、1 分钟 `chrome.alarms` 兜底唤醒与消息转发 |
| `extension/content.js` | 注入 Gemini 与 ChatGPT 页面，填写输入框、点击发送、监听停止按钮消失且文本静默 1.5s 后提取 Markdown/纯文本 |
| `extension/popup.html/.css/.js` | 扩展弹窗，支持一键启动/停止本地守护服务、随 Chrome 自动启动开关、一键复制 MCP 配置与安装命令 |
| `native-host/host.mjs` | Chrome Native Messaging 宿主，供扩展直接启停本地守护进程并生成 MCP 配置 |
| `native-host/install_host.sh` | 一次性安装脚本（macOS / Linux），自动构建服务并向 Chrome 注册 Native Host |
| `mcp-server/src/daemon.ts` | 常驻 HTTP + WebSocket + Streamable HTTP (`/mcp`) 守护服务，支持多客户端共享 8085 端口 |
| `mcp-server/src/proxy.ts` | stdio 代理层，检测到常驻守护运行后自动转发，避免端口冲突 |
| `mcp-server/src/index.ts` | MCP Server 入口，自动复用常驻守护或独立启动 `StdioServerTransport` |
| `mcp-server/src/bridge.ts` | 同进程 `ws` 本地 WebSocket 服务端，负责指令下发、心跳及超时管理 |
| `mcp-server/src/protocol.ts` | WebSocket 与 MCP 指令协议类型和默认常量 |
| `mcp-server/test/bridge.test.ts` | 集成测试（`node --test`） |

---

## 安装与使用

### 第 1 步：构建 MCP Server

```bash
cd gemini-mcp-bridge/mcp-server
npm install
npm run build
```

编译产物位于 `gemini-mcp-bridge/mcp-server/dist/src/index.js`。

运行测试：

```bash
npm test
```

### 第 2 步：加载 Chrome 扩展

1. 打开 Chrome，访问 `chrome://extensions/`
2. 开启右上角「开发者模式」
3. 点击「加载未打包的扩展程序」，选择 `gemini-mcp-bridge/extension/` 目录
4. 在 Chrome 中打开 `https://gemini.google.com/app` 和/或 `https://chatgpt.com/` 并确保已登录账号

### 第 2.5 步：启用弹窗「一键启动」（推荐，仅需执行一次）

加载完 Chrome 扩展后，点开插件弹窗，复制底部提示的一键安装命令并在终端运行一次（也可直接执行）：

```bash
./gemini-mcp-bridge/native-host/install_host.sh <你的扩展ID>
```

安装完成后，再也不用手动开终端：
- 在扩展弹窗里直接点击 **Start Server / Stop Server** 一键启停本地服务。
- 默认开启 **Auto-start local server when Chrome opens**，打开 Chrome 即自动就绪。
- 点击 **Copy MCP Config** 一键复制客户端配置 JSON，且支持多个 MCP 客户端（Antigravity、Cursor、Claude 等）同时连接，不再争抢 8085 端口。

### 第 3 步：在 MCP 客户端中配置

将下面的配置添加到你的 MCP 客户端配置文件中（以 Antigravity 为例，全局配置文件路径为 `~/.gemini/config/mcp_config.json`，也可在界面 **Additional Options (...) > MCP Servers** 中管理；请将路径替换为本机的实际路径）：

```json
{
  "mcpServers": {
    "gemini-bridge": {
      "command": "/opt/homebrew/bin/node",
      "args": [
        "/path/to/YKPlugNova/gemini-mcp-bridge/mcp-server/dist/src/index.js"
      ],
      "env": {
        "GEMINI_BRIDGE_HOST": "127.0.0.1",
        "GEMINI_BRIDGE_PORT": "8085",
        "GEMINI_BRIDGE_TOKEN": "optional-shared-secret"
      }
    }
  }
}
```

> 桌面端应用有时不会继承终端的 `PATH`，因此建议在 `command` 中填写 `node` 的绝对路径（通过 `which node` 查看，例如 macOS Homebrew 下为 `/opt/homebrew/bin/node`）。

配置完成后，新建对话或重载 MCP 服务时，客户端会自动拉起 `gemini-bridge` 并监听 `127.0.0.1:8085`，Chrome 扩展会在几秒内自动连接（也可以在扩展弹窗中点击 `Reconnect` 立即重连）。

### 第 4 步：在 Agent 对话中使用

1. 确保 Chrome 保持运行、扩展已启用，且 `https://gemini.google.com/app` 或 `https://chatgpt.com/` 已登录。
2. 新建一个 Agent 对话，确认扩展弹窗右上角已变为绿色的 `Connected`。
3. 直接用自然语言让 Agent 调用工具即可，例如：
   - **检查连接状态**：「用 `get_bridge_status` 检查浏览器桥接是否已连接」
   - **向 Gemini 提问**：「用 `query_gemini`（设置 `new_chat: true`）让 Gemini 总结一下这段文本」
   - **向 ChatGPT 提问**：「用 `query_chatgpt`（设置 `new_chat: true`）让 ChatGPT 给出对比方案」
   - **多轮追问**：设置 `new_chat: false`，在当前网页对话中继续追问

### 仅在终端手动启动测试（可选）

如果还没有配置 MCP 客户端，只想确认扩展能否连接成功，可在终端手动运行：

```bash
node /path/to/YKPlugNova/gemini-mcp-bridge/mcp-server/dist/src/index.js
```

启动后终端会通过 `stderr` 输出：

```text
[bridge] Listening on ws://127.0.0.1:8085
[mcp] Gemini MCP Bridge stdio transport connected
[bridge] Chrome extension connected
```

此时打开扩展弹窗即可看到右上角变为绿色的 `Connected`。按 `Ctrl+C` 可退出。

---

## Popup 界面说明

点击 Chrome 工具栏中的 **Gemini & ChatGPT MCP Bridge** 图标打开弹窗：

- **右上角状态标签**：`Connected`（已连接 MCP Server）或 `Disconnected`（未连接）
- **Local WebSocket URL & Auth Token + Save**：修改本地 WebSocket 地址（默认 `ws://127.0.0.1:8085`）与可选的共享认证令牌（需与 `GEMINI_BRIDGE_TOKEN` 一致，启用后做双向握手校验并拒绝非扩展来源连接），保存后会立即尝试重连并提示结果
- **Open Gemini tabs / Open ChatGPT tabs**：当前浏览器中已打开的 Gemini 与 ChatGPT 标签页数量
- **Pending requests**：正在等待生成回复的请求数
- **Last heartbeat**：最近一次 WebSocket 心跳响应时间
- **Reconnect**：立即重新连接本地 MCP Server，并在底部显示本次连接结果与时间
- **Open Gemini / Open ChatGPT**：聚焦并切换到对应对话标签页（ChatGPT 会跳过只读 `/share/` 页面）；若没有则自动新建标签页

> **提示**：扩展本身不会自动拉起 Node.js 进程。只要 MCP 客户端或终端没有运行 `index.js`，8085 端口就没有服务监听，弹窗显示 `Disconnected` / `Cannot reach ws://127.0.0.1:8085 (code 1006)` 属于正常现象。

---

## MCP 工具说明

### 1. `query_gemini` / `query_chatgpt`

分别向 Gemini 或 ChatGPT 标签页发送提示词并等待生成完成。默认在后台运行不抢焦点，由 Service Worker 定时驱动防节流检测；若指定 `conversation_id` 且尚未打开，会自动打开对应历史会话。

参数：

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `prompt` | `string` | 是 | - | 发送给网页端模型的提示词 |
| `conversation_id` | `string` | 否 | - | 精准定位或直接打开的会话 ID（`cid`） |
| `tab_id` | `number` | 否 | - | 精准定位的 Chrome 标签页 ID |
| `new_chat` | `boolean` | 否 | `false` | 是否先开启新对话再发送 |
| `model` | `string` | 否 | - | 发送前切换并二次校验的目标模型或模式名称 |
| `thinking` | `string` | 否 | - | 发送前切换并二次校验的思考深度或推理强度（如 `low`/`medium`/`high`/`max`） |
| `focus_tab` | `boolean` | 否 | `false` | 是否将目标标签页切到前台 |
| `confirm_before_send` | `boolean` | 否 | `false` | 填完提示词并切好模型后，在页面右下角挂悬浮确认按钮，等待人工点击后再发送 |
| `include_thoughts` | `boolean` | 否 | `false` | 是否提取并附带模型的思考过程/推理摘要 |
| `return_metadata` | `boolean` | 否 | `false` | 是否返回包含 `conversationId`、`tabId`、`model`、`thinking`、`thoughts` 的结构化 JSON |
| `timeout_ms` | `number` | 否 | `120000` | 最长等待生成超时时间（毫秒，范围 `1000`–`600000`） |
| `quiet_ms` | `number` | 否 | `1500` | 停止按钮消失后，回复文本保持静默不变的判定阈值（毫秒，范围 `300`–`30000`） |
| `format` | `"markdown" \| "text"` | 否 | `"markdown"` | 返回 Markdown 格式或纯文本 |

### 2. `read_conversation`

读取指定 Gemini 或 ChatGPT 会话的全量多轮对话历史（用户提问、模型回复与可选思考过程），以及当前选中的模型与思考档位。支持按 `conversation_id` 或 `tab_id` 定位。

### 3. `list_conversations`

列出当前浏览器中已打开的 Gemini 和 ChatGPT 标签页，包含 `id`、`url`、`title`、`active` 及解析出的 `conversationId`。

### 4. `get_bridge_status`

检查本地 WebSocket 桥接状态、认证开关状态、扩展是否已连接，以及当前打开的所有 Gemini 和 ChatGPT 标签页列表。无必填参数。

---

## 核心实现细节

- **MV3 Service Worker 保活**：`background.js` 在连接建立后每 20 秒发送一次 `{ type: "ping" }` JSON 心跳（配合 Server 端 25 秒心跳与 `pong` 回复），同时注册 1 分钟周期的 `chrome.alarms` 定时唤醒检查，防止 Service Worker 休眠导致断连。
- **动态注入兜底**：若扩展重新加载前 Gemini 页面已打开，`background.js` 在 `chrome.tabs.sendMessage` 失败时会自动通过 `chrome.scripting.executeScript` 注入 `content.js` 再执行指令。
- **安全定位与完成判定**：`content.js` 排除左侧边栏导航区域，只在主对话输入区内匹配发送按钮（`Send message` / `发送消息`）与停止按钮（`Stop response` / `停止生成` 等）；通过 `MutationObserver` 结合定时检查，确认出现新回复内容、停止按钮消失且文本静默超过 `quiet_ms`（默认 1.5 秒）后，将回复 DOM 转为 Markdown 并通过 `chrome.runtime.sendMessage` 回传给 `background.js`。

---

## 常见问题排查

1. **弹窗一直显示 `Cannot reach ws://127.0.0.1:8085 (code 1006)`**
   - 确认 MCP 客户端已正确配置并启动了 `gemini-mcp-bridge`，或在终端手动启动了 `dist/src/index.js`。
   - 检查自定义端口是否与环境变量 `GEMINI_BRIDGE_PORT` 一致。

2. **多个 MCP 客户端同时启用时连接失败或端口冲突**
   - 同一个 `127.0.0.1:8085` 端口同一时间只能被一个 MCP Server 进程监听。如需同时运行多个实例，请为不同实例设置不同的 `GEMINI_BRIDGE_PORT`，并在扩展弹窗中修改对应端口。

3. **修改插件代码后不生效**
   - 在 `chrome://extensions/` 中点击 **Gemini MCP Bridge** 卡片上的刷新按钮（或顶部「更新」）。
   - 如果已打开的 Gemini 页面仍在使用旧内容脚本，刷新一次 Gemini 标签页即可。
