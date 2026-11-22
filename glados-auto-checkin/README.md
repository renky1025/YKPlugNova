# Glados Auto Check-in

Chrome MV3 扩展：在已打开的 Glados 签到页上，一键完成「人机验证 checkbox → Checkin」流程。

![Popup](/assets/glados-auto-checkin.png)

## 安装

1. 打开 `chrome://extensions/`，启用「开发者模式」
2. 点击「加载已解压的扩展程序」，选择本目录 `glados-auto-checkin/`
3. 打开 https://glados.network/console/checkin 并登录

## 使用

1. 点击工具栏中的扩展图标，打开 popup
2. 调整「验证等待时间」（默认 4.0s；Turnstile 通常 1–3s 完成）
3. 点击「立即签到」
4. popup 会分阶段显示进度；完成后按提示核对页面 Points / Daily Punch

## 实现要点

| 层 | 文件 | 职责 |
| --- | --- | --- |
| Manifest | `manifest.json` | MV3、debugger 权限、签到页 host 权限 |
| 控制平面 | `background.js` | CDP 会话、真实鼠标事件、状态机 |
| 页面适配 | `content.js` | 主 frame 按钮定位、状态读取，不派发事件 |
| 交互 | `popup.html/.css/.js` | 手动触发、分阶段反馈 |

**为什么需要 `debugger` 权限**：Cloudflare Turnstile 会校验事件是否由真实用户输入产生。页面脚本用 `element.click()` 派发的事件 `isTrusted=false`，会被忽略。扩展通过 `chrome.debugger` 调用 CDP `Input.dispatchMouseEvent`，由浏览器进程注入输入事件，`isTrusted=true`，因此能通过校验。

**动态注入与 closed shadow DOM 的应对**：Turnstile 的 checkbox 是页面 JS 后期动态注入的组件，且位于 **closed shadow DOM** 中（`element.shadowRoot` 返回 null）。

关键陷阱：**`DOM.querySelectorAll` 并不穿透 shadow DOM**，它等价于 JS 的 `querySelectorAll`；即使 `DOM.getDocument({pierce:true})` 返回的树里包含 shadow 内容，用选择器去查也命中不到。实测脚本与 CDP 查询都返回 0，正是这个原因。

因此改为**手动遍历 CDP 返回的节点树**：从 `DOM.getDocument({depth:-1, pierce:true})` 的 root 出发，递归下降 `children`、`shadowRoots`、`contentDocument`、`pseudoElements`，自行识别 `IFRAME`、checkbox 类节点与「Verify you are human」文本节点。若递归树里没找到，再用 `DOM.getFlattenedDocument`（平坦节点列表）做二次遍历兜底。

- 启动前用 `GC_PING` 探测 content script，缺失时用 `chrome.scripting.executeScript` 主动注入（无需刷新页面）
- content script 只负责主 frame 的 Checkin 按钮定位与状态读取（它读不到 Turnstile 内部）
- 定位阶段 attach debugger 后轮询最多 15s；超时后再做一次「以 Checkin 按钮为基准向上逐点探测」的兜底

**CDP 定位四级策略**（优先级从高到低）：
1. `cdp-node`：树遍历找到 checkbox 节点，取 quad 中心，并用「Verify you are human」文本锚点校验（同高、位于文本左侧）——坐标最精确
2. `cdp-iframe`：按 widget iframe 矩形算中心（左侧约 26px、垂直居中，标准 300×65 按实际高度缩放）
3. `cdp-text`：仅用文本锚点左偏 24px 估算
4. `cdp-point`：以 Checkin 按钮中心为起点向上逐点调用 `DOM.getNodeForLocation`，逐层回溯父节点找 iframe

签到按钮由 content script 在主 frame 定位，坐标同样通过 CDP 派发点击。

**诊断**：popup 的「诊断」按钮输出页面实况（遍历节点数、脚本视角的 iframe/checkbox/文本计数、各候选坐标、最终定位方式与坐标）。定位失败时错误信息也附带该快照。

**状态机**：`connecting → locating → verifying → waiting → checkin → settling → done/error`。每一步通过 `runtime.sendMessage` 广播到 popup。无论成功或失败，`finally` 中都会 `detach` debugger，避免浏览器标签页残留「正在被调试」状态。

## 边界与限制

- 仅在 `https://glados.network/console/checkin` 生效；其他页面会给出明确错误
- 不读取、不存储 Cookie 或账号凭据；依赖用户已登录的浏览器会话
- Turnstile 可能返回交互式挑战（图片选择等），本扩展只处理「勾选 checkbox」这一路径；若出现额外挑战，需手动完成
- 验证等待时间为经验值：过短可能在 Turnstile 未通过时就点击 Checkin；过长则无必要等待。popup 会标注是否读到了明确的通过标记
- 签到结果以 Glados 页面为准；扩展仅回读页面文本作为提示，不解析积分数值

## 已知风险

`chrome.debugger.attach` 时 Chrome 会在标签页顶部显示「扩展程序开始调试」提示条，属浏览器安全设计，无法隐藏。若用户同时打开 DevTools，attach 可能失败，需关闭 DevTools 后重试。
