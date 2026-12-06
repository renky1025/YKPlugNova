(() => {
  if (window.__geminiMcpBridgeLoaded) return;
  window.__geminiMcpBridgeLoaded = true;

  const activeEvaluators = new Map();

  const SITE_ADAPTERS = {
    gemini: {
      name: "Gemini",
      inputSelectors: [
        'rich-textarea .ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"][role="textbox"]',
        '[contenteditable="true"][aria-label*="prompt" i]',
        '[contenteditable="true"][aria-label*="输入"]',
        'rich-textarea [contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]',
        '[contenteditable="true"][role="textbox"]',
        "rich-textarea textarea",
        '[contenteditable="true"]',
      ],
      sendSelectors: [
        'button[data-test-id="send-button"]',
        "button.send-button",
        'button[aria-label="Send message"]',
        'button[aria-label="Send"]',
        'button[aria-label="发送消息"]',
        'button[aria-label="发送"]',
        'button[mattooltip="Send message"]',
        'button[mattooltip="Send"]',
        'button[mattooltip="发送消息"]',
        'button[mattooltip="发送"]',
      ],
      stopSelectors: [
        'button[data-test-id="stop-button"]',
        'button[aria-label="Stop response"]',
        'button[aria-label="Stop generating"]',
        'button[aria-label="Stop"]',
        'button[aria-label="停止响应"]',
        'button[aria-label="停止生成"]',
        'button[aria-label="停止"]',
        'button[mattooltip*="Stop" i]',
        'button[mattooltip*="停止"]',
        "button .stop-icon",
      ],
      newChatSelectors: [
        'a[data-test-id="new-chat-button"]',
        'button[data-test-id="new-chat-button"]',
        'a[aria-label*="New chat" i]',
        'button[aria-label*="New chat" i]',
        'a[aria-label*="新对话"]',
        'button[aria-label*="新对话"]',
        'a[aria-label*="发起新对话"]',
        'button[aria-label*="发起新对话"]',
        'a[href="/app"]',
      ],
      modelPickerSelectors: [
        'button[aria-label*="Open mode picker" i]',
        'button[data-test-id="bard-mode-menu-button"]',
        'button[data-test-id*="mode-picker"]',
        'button[aria-label*="mode picker" i]',
        'button[aria-label*="Switch model" i]',
        'button[aria-label*="切换模型"]',
        'bard-mode-switcher button',
      ],
      thinkingSubmenuKeywords: ["thinking level", "thinking", "思考深度", "思考"],
      responseSelectors: ["model-response", "message-content", ".model-response-text"],
      userSelectors: ["user-query", ".user-query-container", '[data-test-id="user-query"]'],
      thoughtSelectors: [
        "model-thoughts",
        '[data-test-id="thoughts-content"]',
        ".thoughts-content",
        ".thoughts-container",
        ".thought-panel",
      ],
      markdownSelectors: [".markdown", "message-content", ".model-response-text"],
      inputScopeSelector: "input-container, .input-area-container, .input-area, main",
      stopScopeSelector: "main",
      sidebarSelector: 'nav, bard-sidenav, conversations-list, [role="navigation"]',
      isEmptyHome: () => window.location.pathname === "/app",
      extractConversationId: (url) => {
        const s = String(url || window.location.href);
        const gem = s.match(/\/gem\/[^/?#]+\/([a-zA-Z0-9_-]+)/);
        if (gem) return gem[1];
        const app = s.match(/\/app\/([a-zA-Z0-9_-]+)/);
        return app ? app[1] : null;
      },
    },
    chatgpt: {
      name: "ChatGPT",
      inputSelectors: [
        '#prompt-textarea[contenteditable="true"]',
        "div.ProseMirror#prompt-textarea",
        '[contenteditable="true"][aria-label*="ChatGPT" i]',
        '[contenteditable="true"][data-id="root"]',
        "textarea#prompt-textarea",
        '[contenteditable="true"]',
      ],
      sendSelectors: [
        'button[data-testid="send-button"]',
        'button[aria-label="Send prompt"]',
        'button[aria-label="Send"]',
        'button[aria-label="发送提示"]',
        'button[aria-label="发送"]',
      ],
      stopSelectors: [
        'button[data-testid="stop-button"]',
        'button[aria-label="Stop streaming"]',
        'button[aria-label="Stop generating"]',
        'button[aria-label="Stop"]',
        'button[aria-label="停止流式传输"]',
        'button[aria-label="停止生成"]',
        'button[aria-label="停止"]',
      ],
      newChatSelectors: [
        'a[data-testid="create-new-chat-button"]',
        'button[data-testid="create-new-chat-button"]',
        'button[aria-label="New chat"]',
        'a[aria-label="New chat"]',
        'button[aria-label*="新聊天"]',
        'a[aria-label*="新聊天"]',
        'a[href="/"]',
      ],
      modelPickerSelectors: [
        'button[data-testid="model-switcher-dropdown-button"]',
        'button[aria-label*="Model selector" i]',
        'button[aria-label*="选择模型"]',
      ],
      thinkingSubmenuKeywords: ["reasoning effort", "thinking", "推理", "思考"],
      responseSelectors: [
        "[data-response-body]",
        '[data-message-author-role="assistant"]',
        'article[data-turn="assistant"]',
      ],
      userSelectors: ['[data-message-author-role="user"]', 'article[data-turn="user"]'],
      thoughtSelectors: [
        '[data-testid="reasoning-recap"]',
        '[data-testid*="thought"]',
        ".reasoning-summary",
        "details",
      ],
      markdownSelectors: ["[data-response-body]", ".markdown", ".prose"],
      inputScopeSelector: 'form, [data-type="unified-composer"], main',
      stopScopeSelector: "form, main",
      sidebarSelector: 'nav, aside, [role="navigation"]',
      isEmptyHome: () => window.location.pathname === "/",
      extractConversationId: (url) => {
        const s = String(url || window.location.href);
        const g = s.match(/\/g\/[^/?#]+\/c\/([a-zA-Z0-9_-]+)/);
        if (g) return g[1];
        const c = s.match(/\/c\/([a-zA-Z0-9_-]+)/);
        return c ? c[1] : null;
      },
    },
  };

  const NOISE_CLASS_PATTERNS = [
    "cdk-visually-hidden",
    "sr-only",
    "visually-hidden",
    "source-footnote",
    "sources-carousel",
    "citation-pill",
    "code-block-decoration",
  ];

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function normalizeText(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  }

  function detectSite(requestedSite) {
    if (requestedSite && SITE_ADAPTERS[requestedSite]) {
      return requestedSite;
    }
    const host = window.location.hostname.toLowerCase();
    if (host.includes("chatgpt.com") || host.includes("chat.openai.com")) {
      return "chatgpt";
    }
    return "gemini";
  }

  function isOutsideSidebar(el, adapter) {
    return Boolean(el && !el.closest(adapter.sidebarSelector));
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findFirstVisible(selectors, root = document) {
    for (const selector of selectors) {
      const candidates = root.querySelectorAll(selector);
      for (const node of candidates) {
        if (isVisible(node)) return node;
      }
    }
    return null;
  }

  function isNoiseElement(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = node.tagName.toUpperCase();
    if (
      tag === "SCRIPT" ||
      tag === "STYLE" ||
      tag === "NOSCRIPT" ||
      tag === "BUTTON" ||
      tag === "MAT-ICON" ||
      tag === "SVG" ||
      tag === "MODEL-THOUGHTS" ||
      tag === "SOURCES-CAROUSEL-INLINE" ||
      tag === "SOURCE-FOOTNOTE"
    ) {
      return true;
    }
    if (node.getAttribute("aria-hidden") === "true") {
      return true;
    }
    const testId = (node.getAttribute("data-testid") || node.getAttribute("data-test-id") || "").toLowerCase();
    if (testId.includes("thought") || testId.includes("reasoning-recap")) {
      return true;
    }
    const cls = typeof node.className === "string" ? node.className.toLowerCase() : "";
    if (cls) {
      for (const pattern of NOISE_CLASS_PATTERNS) {
        if (cls.includes(pattern)) return true;
      }
    }
    return false;
  }

  async function waitForInputElement(adapter, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const input = findFirstVisible(adapter.inputSelectors);
      if (input) return input;
      await sleep(150);
    }
    throw new Error(`Could not locate ${adapter.name} prompt input element`);
  }

  function setInputPrompt(inputEl, prompt) {
    inputEl.focus();

    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      const proto = Object.getPrototypeOf(inputEl);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(inputEl, prompt);
      } else {
        inputEl.value = prompt;
      }
      inputEl.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, data: prompt, inputType: "insertText" })
      );
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }

    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      selection.removeAllRanges();
      selection.addRange(range);
    }

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, prompt);
    } catch {
      inserted = false;
    }

    const currentText = (inputEl.innerText || inputEl.textContent || "").trim();
    if (!inserted || currentText !== prompt.trim()) {
      inputEl.textContent = "";
      const lines = prompt.split("\n");
      for (const line of lines) {
        const p = document.createElement("p");
        if (line.length > 0) {
          p.textContent = line;
        } else {
          p.appendChild(document.createElement("br"));
        }
        inputEl.appendChild(p);
      }
    }

    inputEl.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt,
      })
    );
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isButtonEnabled(btn) {
    if (!btn || !isVisible(btn)) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute("aria-disabled") === "true") return false;
    return true;
  }

  function readCurrentModel(adapter) {
    const picker = findFirstVisible(adapter.modelPickerSelectors);
    if (!picker) return null;
    const label = (picker.innerText || picker.textContent || picker.getAttribute("aria-label") || "")
      .replace(/\s+/g, " ")
      .trim();
    return label || null;
  }

  function readCurrentThinking() {
    const slider = document.querySelector('input[type="range"][aria-label*="reason" i], [role="slider"][aria-label*="reason" i]');
    if (slider) {
      return slider.getAttribute("aria-valuetext") || slider.getAttribute("aria-valuenow") || slider.value || null;
    }
    const checked = Array.from(document.querySelectorAll('[role="menuitemradio"][aria-checked="true"]'));
    for (const item of checked) {
      const text = (item.innerText || item.textContent || "").trim();
      if (/low|medium|high|max|minimal|extended|低|中|高/i.test(text)) {
        return text;
      }
    }
    return null;
  }

  function findMenuOption(candidates, targetText) {
    const target = normalizeText(targetText);
    let exact = null;
    let partial = null;
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = normalizeText(el.innerText || el.textContent || el.getAttribute("aria-label") || "");
      if (!text) continue;
      if (text === target) {
        exact = el;
        break;
      }
      if (!partial && (text.includes(target) || target.includes(text))) {
        partial = el;
      }
    }
    return exact || partial;
  }

  function getVisibleMenuItems() {
    const selectors = [
      '[role="menuitemradio"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[data-testid^="model-switcher-"]',
      ".mat-mdc-menu-item",
    ];
    const seen = new Set();
    const items = [];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!seen.has(el) && isVisible(el)) {
          seen.add(el);
          items.push(el);
        }
      }
    }
    return items;
  }

  function closeOpenMenus() {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })
    );
  }

  async function selectThinkingLevel(adapter, thinking) {
    const target = normalizeText(thinking);

    // 1. Check for reasoning effort range slider (ChatGPT style)
    const slider = findFirstVisible([
      'input[type="range"][aria-label*="reason" i]',
      'input[type="range"][aria-label*="effort" i]',
      'input[type="range"][aria-label*="think" i]',
      '[role="slider"]',
    ]);

    if (slider && slider.tagName === "INPUT") {
      const min = Number(slider.min || 0);
      const max = Number(slider.max || 3);
      const levelMap = {
        off: min,
        none: min,
        minimal: min,
        low: min,
        medium: Math.round((min + max) / 2),
        high: Math.max(min, max - (max - min >= 3 ? 1 : 0)),
        max,
        extended: max,
      };
      const numericTarget = /^\d+$/.test(target) ? Number(target) : levelMap[target];
      if (numericTarget === undefined || numericTarget < min || numericTarget > max) {
        throw new Error(`Unsupported thinking level "${thinking}" for slider range [${min}, ${max}]`);
      }
      const proto = Object.getPrototypeOf(slider);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) {
        setter.call(slider, String(numericTarget));
      } else {
        slider.value = String(numericTarget);
      }
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      slider.dispatchEvent(new Event("change", { bubbles: true }));
      await sleep(200);

      const actualNow = slider.getAttribute("aria-valuenow") || slider.value;
      if (String(actualNow) !== String(numericTarget)) {
        throw new Error(
          `Thinking slider verification failed: expected ${numericTarget}, got ${actualNow}`
        );
      }
      return slider.getAttribute("aria-valuetext") || String(actualNow);
    }

    // 2. Check submenu trigger or direct menu items (Gemini / menu-based thinking picker)
    let items = getVisibleMenuItems();
    const submenuTrigger = items.find((el) => {
      const text = normalizeText(el.innerText || el.textContent || "");
      return adapter.thinkingSubmenuKeywords.some((kw) => text.includes(kw));
    });
    if (submenuTrigger) {
      submenuTrigger.click();
      await sleep(300);
      items = getVisibleMenuItems();
    }

    const option = findMenuOption(items, thinking);
    if (!option) {
      const available = items
        .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 12);
      closeOpenMenus();
      throw new Error(
        `Thinking level "${thinking}" not found in ${adapter.name} menu. Available: ${available.join(", ") || "none"}`
      );
    }

    option.click();
    await sleep(300);

    const checked =
      option.getAttribute("aria-checked") === "true" || option.getAttribute("aria-selected") === "true";
    const pickerText = normalizeText(readCurrentModel(adapter) || "");
    const optionText = (option.innerText || option.textContent || "").replace(/\s+/g, " ").trim();
    if (!checked && option.isConnected && !pickerText.includes(target)) {
      closeOpenMenus();
      throw new Error(
        `Thinking level "${thinking}" selection could not be verified (aria-checked=${option.getAttribute("aria-checked")})`
      );
    }

    return optionText || thinking;
  }

  async function selectModelAndThinking(adapter, { model, thinking }) {
    let verifiedModel = readCurrentModel(adapter);
    let verifiedThinking = readCurrentThinking();

    if (!model && !thinking) {
      return { model: verifiedModel, thinking: verifiedThinking };
    }

    const picker = findFirstVisible(adapter.modelPickerSelectors);
    if (!picker) {
      throw new Error(`Could not locate ${adapter.name} model/mode picker button`);
    }

    picker.click();
    const deadline = Date.now() + 2_500;
    let items = [];
    while (Date.now() < deadline) {
      items = getVisibleMenuItems();
      if (items.length > 0) break;
      await sleep(100);
    }

    if (model) {
      const targetOption = findMenuOption(items, model);
      if (!targetOption) {
        const available = items
          .map((el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 12);
        closeOpenMenus();
        throw new Error(
          `Model "${model}" not found in ${adapter.name} picker. Available: ${available.join(", ") || "none"}`
        );
      }

      targetOption.click();
      await sleep(350);

      const targetNorm = normalizeText(model);
      const afterPickerText = readCurrentModel(adapter) || "";
      const pickerMatches = normalizeText(afterPickerText).includes(targetNorm);
      const ariaChecked =
        targetOption.getAttribute("aria-checked") === "true" ||
        targetOption.getAttribute("aria-selected") === "true";

      if (!pickerMatches && !ariaChecked) {
        closeOpenMenus();
        throw new Error(
          `Model "${model}" verification failed after clicking option (picker text: "${afterPickerText}")`
        );
      }
      verifiedModel = afterPickerText || model;
    }

    if (thinking) {
      // Re-open picker if selecting model closed the menu
      if (getVisibleMenuItems().length === 0) {
        const reopenedPicker = findFirstVisible(adapter.modelPickerSelectors);
        if (reopenedPicker) {
          reopenedPicker.click();
          await sleep(300);
        }
      }
      verifiedThinking = await selectThinkingLevel(adapter, thinking);
    }

    closeOpenMenus();
    await sleep(150);
    return { model: verifiedModel, thinking: verifiedThinking };
  }

  function waitForManualConfirmation({ requestId, siteName, conversationId, model, thinking, timeoutMs }) {
    return new Promise((resolve, reject) => {
      const existing = document.getElementById("gemini-mcp-bridge-confirm-bar");
      if (existing) existing.remove();

      const bar = document.createElement("div");
      bar.id = "gemini-mcp-bridge-confirm-bar";
      bar.style.cssText = [
        "position:fixed",
        "right:20px",
        "bottom:20px",
        "z-index:2147483647",
        "background:#111827",
        "color:#f9fafb",
        "padding:12px 14px",
        "border-radius:10px",
        "box-shadow:0 10px 25px rgba(0,0,0,0.35)",
        "font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif",
        "font-size:13px",
        "display:flex",
        "align-items:center",
        "gap:10px",
        "border:1px solid #374151",
      ].join(";");

      const info = document.createElement("div");
      const metaParts = [siteName];
      if (conversationId) metaParts.push(`cid:${conversationId.slice(0, 8)}`);
      if (model) metaParts.push(model);
      if (thinking) metaParts.push(`thinking:${thinking}`);
      info.textContent = `MCP Ready (${metaParts.join(" · ")})`;

      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.textContent = "Confirm & Send";
      confirmBtn.style.cssText =
        "background:#2563eb;color:#fff;border:none;border-radius:6px;padding:6px 10px;cursor:pointer;font-weight:600;";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.style.cssText =
        "background:#374151;color:#f9fafb;border:none;border-radius:6px;padding:6px 10px;cursor:pointer;";

      bar.appendChild(info);
      bar.appendChild(confirmBtn);
      bar.appendChild(cancelBtn);
      document.body.appendChild(bar);

      let settled = false;
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        bar.remove();
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for manual confirmation (${requestId})`));
      }, timeoutMs);

      confirmBtn.addEventListener("click", () => {
        cleanup();
        resolve();
      });

      cancelBtn.addEventListener("click", () => {
        cleanup();
        reject(new Error("Query cancelled by user at manual confirmation gate"));
      });
    });
  }

  async function waitAndClickSend(adapter, inputEl, prompt, timeoutMs = 5_000) {
    const scope = inputEl?.closest(adapter.inputScopeSelector) || document;
    const deadline = Date.now() + timeoutMs;

    function findSendButton() {
      for (const selector of adapter.sendSelectors) {
        const buttons = scope.querySelectorAll(selector);
        for (const btn of buttons) {
          if (isOutsideSidebar(btn, adapter) && isButtonEnabled(btn)) {
            return btn;
          }
        }
      }
      return null;
    }

    while (Date.now() < deadline) {
      const btn = findSendButton();
      if (btn) {
        btn.click();
        await sleep(500);
        const remaining = (inputEl.innerText || inputEl.value || inputEl.textContent || "").trim();
        if (!remaining || remaining !== prompt.trim() || isStopButtonVisible(adapter)) {
          return;
        }
        inputEl.focus();
        inputEl.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          })
        );
        await sleep(250);
        const retryBtn = findSendButton();
        if (retryBtn) retryBtn.click();
        return;
      }
      await sleep(100);
    }
    throw new Error(`${adapter.name} send button not found or remained disabled`);
  }

  function isStopButtonVisible(adapter) {
    const scopes = Array.from(document.querySelectorAll(adapter.stopScopeSelector));
    const searchRoots = scopes.length > 0 ? scopes : [document];
    for (const scope of searchRoots) {
      for (const selector of adapter.stopSelectors) {
        const nodes = scope.querySelectorAll(selector);
        for (const node of nodes) {
          const btn = node.closest("button") || node;
          if (
            isOutsideSidebar(btn, adapter) &&
            isVisible(btn) &&
            !btn.disabled &&
            btn.getAttribute("aria-disabled") !== "true"
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function getResponseNodes(adapter) {
    for (const selector of adapter.responseSelectors) {
      const nodes = Array.from(document.querySelectorAll(selector));
      if (nodes.length > 0) return nodes;
    }
    return [];
  }

  function getMarkdownContainer(adapter, responseNode) {
    if (!responseNode) return null;
    for (const selector of adapter.markdownSelectors) {
      const match = responseNode.querySelector(selector);
      if (match) return match;
    }
    return responseNode;
  }

  function extractPlainText(node) {
    if (!node) return "";
    return (node.innerText || node.textContent || "").trim();
  }

  function extractThoughts(adapter, responseNode) {
    if (!responseNode) return "";
    const parts = [];
    for (const selector of adapter.thoughtSelectors) {
      const nodes = responseNode.querySelectorAll(selector);
      for (const node of nodes) {
        const clone = node.cloneNode(true);
        clone.querySelectorAll("button, mat-icon, svg, .cdk-visually-hidden, .sr-only").forEach((el) => el.remove());
        const text = (clone.innerText || clone.textContent || "").trim();
        if (text && !parts.includes(text)) {
          parts.push(text);
        }
      }
    }
    return parts.join("\n\n").trim();
  }

  function domToMarkdown(root) {
    if (!root) return "";

    function convertChildren(parent, ctx) {
      let out = "";
      for (const child of parent.childNodes) {
        out += convertNode(child, ctx);
      }
      return out;
    }

    function convertCodeBlock(el) {
      const pre = el.tagName === "PRE" ? el : el.querySelector("pre");
      const code = (pre || el).querySelector("code") || pre || el;
      let lang = "";

      const langHeader =
        el.querySelector?.(".code-block-decoration span, .header span, [data-lang]") || null;
      if (langHeader) {
        const candidate = (langHeader.getAttribute("data-lang") || langHeader.textContent || "").trim();
        if (candidate && candidate.length < 32 && !candidate.includes(" ")) {
          lang = candidate.toLowerCase();
        }
      }

      if (!lang && code.className) {
        const match = String(code.className).match(/language-([a-z0-9_+-]+)/i);
        if (match) lang = match[1].toLowerCase();
      }

      const rawCode = (code.textContent || "").replace(/\n+$/, "");
      return `\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
    }

    function convertList(listEl, ordered, depth) {
      let idx = Number(listEl.getAttribute("start")) || 1;
      let out = "\n";
      for (const child of listEl.children) {
        if (child.tagName !== "LI") continue;
        const indent = "  ".repeat(depth);
        const prefix = ordered ? `${idx}. ` : "- ";
        idx += 1;
        const body = convertChildren(child, { listDepth: depth + 1 })
          .trim()
          .replace(/\n{2,}/g, "\n" + indent + "  ");
        out += `${indent}${prefix}${body}\n`;
      }
      return out + "\n";
    }

    function convertTable(tableEl) {
      const rows = Array.from(tableEl.querySelectorAll("tr"));
      if (rows.length === 0) return "";
      const lines = [];
      rows.forEach((tr, rowIndex) => {
        const cells = Array.from(tr.querySelectorAll("th, td")).map((cell) =>
          convertChildren(cell, { listDepth: 0 }).replace(/\s+/g, " ").trim().replace(/\|/g, "\\|")
        );
        if (cells.length === 0) return;
        lines.push(`| ${cells.join(" | ")} |`);
        if (rowIndex === 0) {
          lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
        }
      });
      return `\n\n${lines.join("\n")}\n\n`;
    }

    function convertNode(node, ctx) {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue || "";
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return "";
      }

      if (isNoiseElement(node)) {
        return "";
      }

      const tag = node.tagName.toUpperCase();

      if (tag === "TABLE-BLOCK") {
        const innerTable = node.querySelector("table");
        return innerTable ? convertTable(innerTable) : convertChildren(node, ctx);
      }

      if (tag === "CODE-BLOCK" || tag === "PRE") {
        return convertCodeBlock(node);
      }

      if (tag === "CODE") {
        if (node.closest("pre")) return node.textContent || "";
        const text = (node.textContent || "").trim();
        return text ? `\`${text}\`` : "";
      }

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const text = convertChildren(node, ctx).trim();
        return text ? `\n\n${"#".repeat(level)} ${text}\n\n` : "";
      }

      if (tag === "P") {
        const text = convertChildren(node, ctx).trim();
        return text ? `${text}\n\n` : "";
      }

      if (tag === "BR") {
        return "\n";
      }

      if (tag === "HR") {
        return "\n\n---\n\n";
      }

      if (tag === "STRONG" || tag === "B") {
        const text = convertChildren(node, ctx).trim();
        return text ? `**${text}**` : "";
      }

      if (tag === "EM" || tag === "I") {
        const text = convertChildren(node, ctx).trim();
        return text ? `*${text}*` : "";
      }

      if (tag === "DEL" || tag === "S") {
        const text = convertChildren(node, ctx).trim();
        return text ? `~~${text}~~` : "";
      }

      if (tag === "A") {
        const text = convertChildren(node, ctx).trim() || node.getAttribute("href") || "";
        const href = node.getAttribute("href");
        return href ? `[${text}](${href})` : text;
      }

      if (tag === "BLOCKQUOTE") {
        const inner = convertChildren(node, ctx).trim();
        if (!inner) return "";
        return `\n\n${inner
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n")}\n\n`;
      }

      if (tag === "UL") {
        return convertList(node, false, ctx.listDepth || 0);
      }

      if (tag === "OL") {
        return convertList(node, true, ctx.listDepth || 0);
      }

      if (tag === "TABLE") {
        return convertTable(node);
      }

      return convertChildren(node, ctx);
    }

    return convertChildren(root, { listDepth: 0 })
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function extractConversationTurns(adapter, includeThoughts) {
    const turns = [];
    const combinedSelector = [...adapter.userSelectors, ...adapter.responseSelectors].join(", ");
    const rawNodes = Array.from(document.querySelectorAll(combinedSelector));

    // Deduplicate nested matches (keep outermost matching turn container)
    const turnNodes = rawNodes.filter(
      (node) => !rawNodes.some((other) => other !== node && other.contains(node))
    );

    for (const node of turnNodes) {
      const isUser = adapter.userSelectors.some((sel) => node.matches(sel));
      if (isUser) {
        const text = extractPlainText(node);
        const markdown = domToMarkdown(node) || text;
        if (!text && !markdown) continue;
        turns.push({
          index: turns.length,
          role: "user",
          markdown,
          text,
        });
      } else {
        const container = getMarkdownContainer(adapter, node);
        const text = extractPlainText(container);
        const markdown = domToMarkdown(container) || text;
        const thoughts = includeThoughts ? extractThoughts(adapter, node) : "";
        if (!text && !markdown && !thoughts) continue;
        const turn = {
          index: turns.length,
          role: "assistant",
          markdown,
          text,
        };
        if (thoughts) {
          turn.thoughts = thoughts;
        }
        turns.push(turn);
      }
    }

    return turns;
  }

  function observeLatestResponse(adapter, { requestId, initialCount, initialLastText, quietMs, timeoutMs, includeThoughts }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let hasStarted = false;
      let lastSeenText = "";
      let lastChangedAt = Date.now();
      let quietTimer = null;

      const observer = new MutationObserver(() => evaluate());
      const pollTimer = setInterval(() => evaluate(), 250);
      const hardTimer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${adapter.name} response`));
      }, timeoutMs);

      function cleanup() {
        if (settled) return;
        settled = true;
        activeEvaluators.delete(requestId);
        observer.disconnect();
        clearInterval(pollTimer);
        clearTimeout(hardTimer);
        if (quietTimer) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
      }

      function hasNewResponse(nodes, text) {
        if (!text) return false;
        if (nodes.length > initialCount) return true;
        return nodes.length > 0 && text !== initialLastText;
      }

      function finishIfStable() {
        if (settled) return;
        if (isStopButtonVisible(adapter)) {
          scheduleFinish();
          return;
        }
        const latestNodes = getResponseNodes(adapter);
        const latestNode = latestNodes[latestNodes.length - 1];
        const target = getMarkdownContainer(adapter, latestNode);
        const text = extractPlainText(target);
        if (!hasNewResponse(latestNodes, text)) {
          quietTimer = null;
          return;
        }
        if (text !== lastSeenText) {
          lastSeenText = text;
          lastChangedAt = Date.now();
          scheduleFinish();
          return;
        }
        const markdown = domToMarkdown(target) || text;
        const thoughts = includeThoughts ? extractThoughts(adapter, latestNode) : "";
        cleanup();
        resolve({ markdown, text, thoughts: thoughts || undefined });
      }

      function scheduleFinish() {
        if (quietTimer) clearTimeout(quietTimer);
        quietTimer = setTimeout(() => finishIfStable(), quietMs);
      }

      function evaluate() {
        if (settled) return;

        const stopVisible = isStopButtonVisible(adapter);
        const nodes = getResponseNodes(adapter);
        const latestNode = nodes.length > 0 ? nodes[nodes.length - 1] : null;
        const container = getMarkdownContainer(adapter, latestNode);
        const currentText = extractPlainText(container);

        const isNewTurn = hasNewResponse(nodes, currentText);

        if (stopVisible || isNewTurn) {
          hasStarted = true;
        }

        if (!hasStarted) return;

        if (currentText !== lastSeenText) {
          lastSeenText = currentText;
          lastChangedAt = Date.now();
          if (quietTimer) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
        }

        if (stopVisible || !isNewTurn) {
          if (quietTimer) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
          return;
        }

        // If woken by background tick after quietMs has already elapsed, finish immediately
        if (Date.now() - lastChangedAt >= quietMs) {
          finishIfStable();
          return;
        }

        if (!quietTimer) {
          scheduleFinish();
        }
      }

      activeEvaluators.set(requestId, evaluate);

      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });

      evaluate();
    });
  }

  async function maybeStartNewChat(adapter) {
    if (getResponseNodes(adapter).length === 0 && adapter.isEmptyHome()) {
      return;
    }
    const btn = findFirstVisible(adapter.newChatSelectors);
    if (!btn) return;
    btn.click();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (getResponseNodes(adapter).length === 0) break;
      await sleep(150);
    }
    await sleep(300);
  }

  async function runQuery(requestId, payload) {
    const startedAt = Date.now();
    const site = detectSite(payload.site);
    const adapter = SITE_ADAPTERS[site];
    const timeoutMs = Number(payload.timeoutMs) || 120_000;
    const quietMs = Number(payload.quietMs) || 1_500;

    try {
      if (payload.newChat && !payload.conversationId) {
        await maybeStartNewChat(adapter);
      }

      const inputEl = await waitForInputElement(adapter, 10_000);
      const { model: activeModel, thinking: activeThinking } = await selectModelAndThinking(adapter, {
        model: payload.model,
        thinking: payload.thinking,
      });

      const initialNodes = getResponseNodes(adapter);
      const initialCount = initialNodes.length;
      const initialLastText =
        initialCount > 0
          ? extractPlainText(getMarkdownContainer(adapter, initialNodes[initialCount - 1]))
          : "";

      setInputPrompt(inputEl, payload.prompt);

      if (payload.confirmBeforeSend) {
        await waitForManualConfirmation({
          requestId,
          siteName: adapter.name,
          conversationId: adapter.extractConversationId(window.location.href),
          model: activeModel,
          thinking: activeThinking,
          timeoutMs: Math.max(15_000, timeoutMs),
        });
      }

      await waitAndClickSend(adapter, inputEl, payload.prompt, 5_000);

      const { markdown, text, thoughts } = await observeLatestResponse(adapter, {
        requestId,
        initialCount,
        initialLastText,
        quietMs,
        timeoutMs,
        includeThoughts: Boolean(payload.includeThoughts),
      });

      chrome.runtime.sendMessage({
        type: "bridge_response",
        requestId,
        ok: true,
        data: {
          site,
          markdown,
          text,
          thoughts,
          url: window.location.href,
          conversationId: adapter.extractConversationId(window.location.href),
          model: activeModel,
          thinking: activeThinking,
          elapsedMs: Date.now() - startedAt,
        },
      });
    } catch (err) {
      chrome.runtime.sendMessage({
        type: "bridge_response",
        requestId,
        ok: false,
        error: err?.message || String(err),
      });
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "query_poll_tick") {
      const fn = activeEvaluators.get(message.requestId);
      if (fn) fn();
      sendResponse({ ok: true });
      return false;
    }

    if (message?.type === "read_conversation") {
      try {
        const site = detectSite(message.payload?.site);
        const adapter = SITE_ADAPTERS[site];
        const includeThoughts = message.payload?.includeThoughts !== false;
        const turns = extractConversationTurns(adapter, includeThoughts);
        sendResponse({
          ok: true,
          data: {
            site,
            url: window.location.href,
            title: document.title,
            conversationId: adapter.extractConversationId(window.location.href),
            model: readCurrentModel(adapter),
            thinking: readCurrentThinking(),
            turns,
          },
        });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
      return false;
    }

    if (message?.type !== "execute_query") return false;
    if (!message.payload?.prompt) {
      sendResponse({ accepted: false, error: "Missing prompt" });
      return false;
    }

    sendResponse({ accepted: true });
    runQuery(message.requestId, message.payload);
    return false;
  });
})();
