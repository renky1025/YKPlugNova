/**
 * Glados Auto Check-in — control plane.
 *
 * Responsibility: CDP session lifecycle, trusted input synthesis, and the
 * check-in state machine.
 *
 * Widget discovery rationale: the Turnstile widget lives inside a closed
 * shadow root, so neither `document.querySelectorAll` nor CDP
 * `DOM.querySelectorAll` can reach it (the latter is NOT shadow-piercing).
 * The only reliable way is to walk the node tree returned by
 * `DOM.getDocument({pierce:true})` manually, descending through `children`,
 * `shadowRoots`, `contentDocument` and `pseudoElements`.
 */
(() => {
  'use strict';

  const DEBUG_VERSION = '1.3';
  const DEFAULT_WAIT_MS = 4000;
  const MAX_VERIFY_MS = 12000;
  const RESULT_SETTLE_MS = 1600;
  const POLL_MS = 300;
  const TARGET_POLL_MS = 350;
  const TARGET_TIMEOUT_MS = 15000;
  const WIDGET_HEIGHT = 65;

  let running = false;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cdp = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);
  const emit = (type, payload = {}) => { chrome.runtime.sendMessage({ type, ...payload }).catch(() => {}); };
  const stage = (name, detail = '') => emit('GC_STATUS', { stage: name, detail });

  function attrMap(attrs) {
    const map = {};
    if (!attrs) return map;
    for (let i = 0; i < attrs.length; i += 2) map[attrs[i]] = attrs[i + 1];
    return map;
  }

  function quadBox(q) {
    const xs = [q[0], q[2], q[4], q[6]];
    const ys = [q[1], q[3], q[5], q[7]];
    return {
      x: xs.reduce((a, b) => a + b, 0) / 4,
      y: ys.reduce((a, b) => a + b, 0) / 4,
      w: Math.max(...xs) - Math.min(...xs),
      h: Math.max(...ys) - Math.min(...ys),
    };
  }

  async function ensureContentScript(tabId) {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'GC_PING' }).catch(() => null);
    if (ping && ping.ok) return;
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  }

  async function getTargets(tabId) {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'GC_GET_TARGETS' }).catch(() => null);
    if (!res || !res.ok) throw new Error('无法读取页面元素，请刷新签到页后重试');
    return res.data;
  }

  async function readState(tabId) {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'GC_GET_STATE' }).catch(() => null);
    return res && res.ok ? res.data : null;
  }

  async function resolveActiveTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) throw new Error('未找到当前标签页');
    if (!/^https:\/\/glados\.network\/console\/checkin\b/.test(tab.url || '')) {
      throw new Error('当前页面不是签到页，请先打开 https://glados.network/console/checkin');
    }
    await ensureContentScript(tab.id);
    return tab.id;
  }

  /**
   * Walk the CDP node tree, descending through shadow roots and content
   * documents. Returns nodes that could be the widget iframe, a checkbox, or
   * the "Verify you are human" text.
   */
  async function walkTree(tabId) {
    const { root } = await cdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    const iframes = [];
    const checkboxNodes = [];
    const verifyTexts = [];
    const stack = [root];
    let visited = 0;

    while (stack.length && visited < 200000) {
      const node = stack.pop();
      visited += 1;
      if (!node) continue;
      const tag = node.nodeName || '';

      if (tag === 'IFRAME') {
        iframes.push(node);
      } else if (tag === '#text') {
        if (/verify you are human/i.test(node.nodeValue || '')) verifyTexts.push(node);
      } else if (tag === 'INPUT' || tag === 'DIV' || tag === 'SPAN' || tag === 'LABEL' || tag === 'A') {
        const a = attrMap(node.attributes);
        const type = (a.type || '').toLowerCase();
        if (type === 'checkbox' || (a.role || '').toLowerCase() === 'checkbox' || a['aria-checked'] !== undefined) {
          checkboxNodes.push(node);
        }
      }

      if (node.children) for (const c of node.children) stack.push(c);
      if (node.shadowRoots) for (const s of node.shadowRoots) stack.push(s);
      if (node.contentDocument) stack.push(node.contentDocument);
      if (node.pseudoElements) for (const p of node.pseudoElements) stack.push(p);
    }
    return { iframes, checkboxNodes, verifyTexts, visited };
  }

  /**
   * Second opinion: `DOM.getFlattenedDocument` returns a flat node list that
   * explicitly includes shadow and frame content. Some Chrome builds omit
   * closed shadow roots from the recursive tree, so this catches that case.
   */
  async function walkFlat(tabId) {
    const { nodes } = await cdp(tabId, 'DOM.getFlattenedDocument', { depth: -1, pierce: true });
    const iframes = [];
    const checkboxNodes = [];
    const verifyTexts = [];
    for (const node of nodes || []) {
      const tag = node.nodeName || '';
      if (tag === 'IFRAME') {
        iframes.push(node);
      } else if (tag === '#text' && /verify you are human/i.test(node.nodeValue || '')) {
        verifyTexts.push(node);
      } else if (tag === 'INPUT' || tag === 'DIV' || tag === 'SPAN' || tag === 'LABEL' || tag === 'A') {
        const a = attrMap(node.attributes);
        const type = (a.type || '').toLowerCase();
        if (type === 'checkbox' || (a.role || '').toLowerCase() === 'checkbox' || a['aria-checked'] !== undefined) {
          checkboxNodes.push(node);
        }
      }
    }
    return { iframes, checkboxNodes, verifyTexts, visited: (nodes || []).length };
  }

  async function walkDom(tabId) {
    let result = await walkTree(tabId);
    if (!result.iframes.length && !result.verifyTexts.length) {
      try {
        const flat = await walkFlat(tabId);
        if (flat.iframes.length || flat.verifyTexts.length) result = flat;
      } catch (_err) { /* flattened document is optional */ }
    }
    return result;
  }

  /** Content quads in main-frame viewport coords; optionally scroll into view first. */
  async function boxOf(tabId, nodeId, scroll) {
    if (!nodeId) return null;
    if (scroll) await cdp(tabId, 'DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => {});
    try {
      const { quads } = await cdp(tabId, 'DOM.getContentQuads', { nodeId });
      if (!quads || !quads.length) return null;
      const box = quadBox(quads[0]);
      return box.w > 0 && box.h > 0 ? box : null;
    } catch (_err) {
      return null;
    }
  }

  function iframeScore(c) {
    let s = 0;
    if (/cloudflare|turnstile|challenge/i.test(c.src || '')) s += 40;
    if (Math.abs(c.h - WIDGET_HEIGHT) <= 16) s += 40;
    if (c.w >= 110 && c.w <= 420) s += 30;
    return s;
  }

  async function probeAboveCheckin(tabId, rect) {
    const cx = Math.round(rect.x + rect.width / 2);
    const start = Math.round(rect.y) - 10;
    for (let y = start; y > start - 340; y -= 6) {
      let nodeId;
      try {
        const { backendNodeId } = await cdp(tabId, 'DOM.getNodeForLocation', {
          x: cx,
          y,
          includeUserAgentShadowDOM: true,
        });
        if (!backendNodeId) continue;
        const { nodeIds } = await cdp(tabId, 'DOM.pushNodesByBackendIdsToFrontend', {
          backendNodeIds: [backendNodeId],
        });
        nodeId = nodeIds && nodeIds[0];
      } catch (_err) {
        continue;
      }
      let cur = nodeId;
      for (let depth = 0; depth < 10 && cur; depth += 1) {
        let node;
        try {
          ({ node } = await cdp(tabId, 'DOM.describeNode', { nodeId: cur }));
        } catch (_err) {
          break;
        }
        if (!node) break;
        if (node.nodeName === 'IFRAME') {
          const box = await boxOf(tabId, cur, false);
          if (box) {
            const scale = box.h / WIDGET_HEIGHT;
            return {
              x: Math.round(box.x - box.w / 2 + 26 * scale),
              y: Math.round(box.y),
              source: 'cdp-point',
            };
          }
          break;
        }
        cur = node.parentId || null;
      }
    }
    return null;
  }

  /**
   * Locate the Turnstile checkbox center. Strategy ladder, most precise first.
   * `checkinRect` is only used by the last-resort point probe.
   */
  async function locateCheckbox(tabId, checkinRect) {
    const info = {
      checkbox: null,
      visited: 0,
      iframeCount: 0,
      checkboxCount: 0,
      textCount: 0,
      iframes: [],
      checkboxes: [],
      verifyText: null,
      error: null,
    };
    try {
      await cdp(tabId, 'DOM.enable');
      const walk = await walkDom(tabId);
      info.visited = walk.visited;
      info.iframeCount = walk.iframes.length;
      info.checkboxCount = walk.checkboxNodes.length;
      info.textCount = walk.verifyTexts.length;

      for (const node of walk.verifyTexts) {
        const box = await boxOf(tabId, node.nodeId, false);
        if (box) { info.verifyText = box; break; }
      }
      for (const node of walk.checkboxNodes) {
        const box = await boxOf(tabId, node.nodeId, false);
        if (box && box.w >= 10 && box.w <= 60 && box.h >= 10 && box.h <= 60) info.checkboxes.push(box);
      }
      for (const node of walk.iframes) {
        const box = await boxOf(tabId, node.nodeId, false);
        if (!box) continue;
        const src = attrMap(node.attributes).src || '';
        info.iframes.push({ ...box, src, score: iframeScore({ ...box, src }) });
      }
      info.iframes.sort((a, b) => b.score - a.score);

      // 1) exact checkbox node beside the text anchor
      if (info.verifyText) {
        const t = info.verifyText;
        const exact = info.checkboxes
          .filter((c) => c.x < t.x - t.w / 2 + 6 && Math.abs(c.y - t.y) <= 26)
          .sort((a, b) => Math.abs(a.y - t.y) - Math.abs(b.y - t.y))[0];
        if (exact) {
          info.checkbox = { x: Math.round(exact.x), y: Math.round(exact.y), source: 'cdp-node' };
          return info;
        }
      }

      // 2) widget iframe geometry
      const best = info.iframes[0];
      if (best) {
        const scale = best.h / WIDGET_HEIGHT;
        info.checkbox = {
          x: Math.round(best.x - best.w / 2 + 26 * scale),
          y: Math.round(best.y),
          source: 'cdp-iframe',
        };
        return info;
      }

      // 3) text anchor alone
      if (info.verifyText) {
        const t = info.verifyText;
        info.checkbox = { x: Math.round(t.x - t.w / 2 - 24), y: Math.round(t.y), source: 'cdp-text' };
        return info;
      }

      // 4) last resort: probe upward from the Checkin button
      if (checkinRect) {
        const found = await probeAboveCheckin(tabId, checkinRect);
        if (found) { info.checkbox = found; return info; }
      }
    } catch (err) {
      info.error = err.message || String(err);
    }
    return info;
  }

  function formatDiagnostics(targets, info) {
    const lines = [];
    if (!targets || !targets.diagnostics) {
      lines.push('（页面脚本无响应）');
    } else {
      lines.push(`视口 ${targets.diagnostics.viewport}`);
      const btns = targets.diagnostics.buttons || [];
      if (btns.length) lines.push(`按钮: ${btns.join(' | ')}`);
    }
    if (info) {
      lines.push(`CDP 树遍历节点 ${info.visited} / iframe ${info.iframeCount} / checkbox ${info.checkboxCount} / 文本 ${info.textCount}`);
      for (const f of info.iframes.slice(0, 8)) {
        lines.push(`  iframe ${Math.round(f.w)}x${Math.round(f.h)} @(${Math.round(f.x)},${Math.round(f.y)}) src=${(f.src || '(空)').slice(0, 80)}`);
      }
      for (const c of info.checkboxes.slice(0, 8)) {
        lines.push(`  checkbox ${Math.round(c.w)}x${Math.round(c.h)} @(${Math.round(c.x)},${Math.round(c.y)})`);
      }
      if (info.verifyText) {
        lines.push(`  文本锚点 @(${Math.round(info.verifyText.x)},${Math.round(info.verifyText.y)}) ${Math.round(info.verifyText.w)}x${Math.round(info.verifyText.h)}`);
      }
      if (info.error) lines.push(`  CDP 错误: ${info.error}`);
      lines.push(`  候选: ${info.checkbox ? `${info.checkbox.source} @(${info.checkbox.x},${info.checkbox.y})` : '无'}`);
    }
    return lines.join('\n');
  }

  async function waitForTargets(tabId) {
    const deadline = Date.now() + TARGET_TIMEOUT_MS;
    let targets = null;
    let info = null;
    while (Date.now() < deadline) {
      targets = await getTargets(tabId);
      info = await locateCheckbox(tabId, null);
      if (targets.checkin && info.checkbox) return { targets, info };
      await sleep(TARGET_POLL_MS);
    }
    // Last resort once: probe relative to the Checkin button.
    if (targets && targets.checkin) {
      const rescue = await locateCheckbox(tabId, targets.checkin.rect);
      if (rescue.checkbox) return { targets, info: rescue };
      info = rescue;
    }
    throw new Error(
      `等待 ${TARGET_TIMEOUT_MS / 1000}s 仍未定位到验证组件。页面实况：\n${formatDiagnostics(targets, info)}`
    );
  }

  async function sendRealClick(tabId, point) {
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
    await sleep(70);
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
  }

  async function waitAfterVerify(tabId, waitMs) {
    const start = Date.now();
    const limit = Math.min(waitMs, MAX_VERIFY_MS);
    while (Date.now() - start < limit) {
      const state = await readState(tabId);
      const hit = state && state.notice && state.notice.some((n) => /success|already|checked in|complete/i.test(n));
      if (hit) return { verifiedHint: true, waitedMs: Date.now() - start };
      await sleep(POLL_MS);
    }
    return { verifiedHint: false, waitedMs: limit };
  }

  function summarize(state, verifiedHint, waitedMs, source) {
    const sourceLabel = {
      'cdp-node': 'CDP 精确节点',
      'cdp-iframe': 'CDP iframe 几何',
      'cdp-text': 'CDP 文本锚点',
      'cdp-point': 'CDP 坐标探测',
    }[source] || source;
    const lines = [];
    lines.push(verifiedHint ? '人机验证已通过' : '人机验证点击已提交');
    lines.push(`定位方式：${sourceLabel}`);
    lines.push(`验证等待 ${(waitedMs / 1000).toFixed(1)}s`);
    if (state) {
      if (state.checkinLabel) lines.push(`按钮状态：${state.checkinLabel}`);
      if (state.notice && state.notice.length) lines.push(...state.notice.slice(0, 5));
    }
    lines.push('请核对页面 Points / Daily Punch 是否更新');
    return lines.join('\n');
  }

  async function withDebugger(tabId, fn) {
    let attached = false;
    try {
      await chrome.debugger.attach({ tabId }, DEBUG_VERSION);
      attached = true;
      await cdp(tabId, 'Runtime.enable');
      return await fn();
    } finally {
      if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }

  async function runFlow(waitMs) {
    if (running) throw new Error('已有签到流程正在执行');
    running = true;
    try {
      stage('connecting', '正在连接浏览器输入通道');
      const tabId = await resolveActiveTab();

      return await withDebugger(tabId, async () => {
        stage('locating', '正在遍历 DOM 树查找验证组件');
        const { targets, info } = await waitForTargets(tabId);
        const checkbox = info.checkbox;
        const checkinPoint = { x: targets.checkin.center.x, y: targets.checkin.center.y };

        stage('verifying', `正在点击人机验证（${checkbox.source}）`);
        await sendRealClick(tabId, checkbox);

        stage('waiting', '等待验证完成');
        const { verifiedHint, waitedMs } = await waitAfterVerify(tabId, waitMs);

        stage('checkin', '正在点击 Checkin');
        await sendRealClick(tabId, checkinPoint);

        stage('settling', '正在读取签到结果');
        await sleep(RESULT_SETTLE_MS);
        const state = await readState(tabId);

        const message = summarize(state, verifiedHint, waitedMs, checkbox.source);
        stage('done', '');
        return { ok: true, message, checkboxSource: checkbox.source, verifiedHint };
      });
    } finally {
      running = false;
    }
  }

  async function runDiagnose() {
    const tabId = await resolveActiveTab();
    const targets = await getTargets(tabId);
    return withDebugger(tabId, async () => {
      const info = await locateCheckbox(tabId, targets.checkin ? targets.checkin.rect : null);
      return `URL: ${targets.url}\nCheckin: ${targets.checkin ? JSON.stringify(targets.checkin.rect) : '未找到'}\n${formatDiagnostics(targets, info)}`;
    });
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;

    if (message.type === 'GC_START') {
      const waitMs = Number(message.waitMs) > 0 ? Number(message.waitMs) : DEFAULT_WAIT_MS;
      runFlow(waitMs)
        .then((result) => sendResponse({ ok: true, data: result }))
        .catch((err) => {
          stage('error', err.message);
          sendResponse({ ok: false, error: err.message || String(err) });
        });
      return true;
    }

    if (message.type === 'GC_DIAGNOSE') {
      runDiagnose()
        .then((text) => sendResponse({ ok: true, text }))
        .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
      return true;
    }

    return undefined;
  });
})();
