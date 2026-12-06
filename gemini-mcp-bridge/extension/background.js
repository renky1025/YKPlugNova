const DEFAULT_WS_URL = "ws://127.0.0.1:8085";
const NATIVE_HOST_NAME = "com.ykplugnova.gemini_mcp_bridge";
const KEEPALIVE_ALARM = "gemini-bridge-keepalive";
const HEARTBEAT_INTERVAL_MS = 20_000;
const QUERY_TICK_INTERVAL_MS = 1_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

const SITE_CONFIG = {
  gemini: {
    label: "Gemini",
    urlPatterns: ["https://gemini.google.com/*"],
    defaultUrl: "https://gemini.google.com/app",
    isEligibleTab: () => true,
    extractConversationId: (url) => {
      if (!url) return null;
      const gemMatch = String(url).match(/\/gem\/[^/?#]+\/([a-zA-Z0-9_-]+)/);
      if (gemMatch) return gemMatch[1];
      const appMatch = String(url).match(/\/app\/([a-zA-Z0-9_-]+)/);
      return appMatch ? appMatch[1] : null;
    },
    buildConversationUrl: (cid) => `https://gemini.google.com/app/${encodeURIComponent(cid)}`,
  },
  chatgpt: {
    label: "ChatGPT",
    urlPatterns: ["https://chatgpt.com/*", "https://chat.openai.com/*"],
    defaultUrl: "https://chatgpt.com/",
    isEligibleTab: (tab) => !String(tab.url || "").includes("/share/"),
    extractConversationId: (url) => {
      if (!url) return null;
      const gMatch = String(url).match(/\/g\/[^/?#]+\/c\/([a-zA-Z0-9_-]+)/);
      if (gMatch) return gMatch[1];
      const cMatch = String(url).match(/\/c\/([a-zA-Z0-9_-]+)/);
      return cMatch ? cMatch[1] : null;
    },
    buildConversationUrl: (cid) => `https://chatgpt.com/c/${encodeURIComponent(cid)}`,
  },
};

let ws = null;
let currentWsUrl = DEFAULT_WS_URL;
let currentAuthToken = "";
let autoStartEnabled = true;
let manuallyStopped = false;
let nativeHostState = {
  installed: false,
  checked: false,
  running: false,
  pid: null,
  mcpConfig: null,
  httpMcpUrl: null,
  error: null,
};
let serverVerified = false;
let pendingAuthNonce = null;
let authAckTimer = null;
let reconnectDelayMs = RECONNECT_MIN_MS;
let reconnectTimer = null;
let heartbeatTimer = null;
let lastConnectedAt = null;
let lastPongAt = null;
let lastError = null;

// Active query requests awaiting completion from content.js
const pendingRequests = new Map();

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function loadConfig() {
  const stored = await chrome.storage.local.get(["wsUrl", "authToken", "autoStart"]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) {
    currentWsUrl = stored.wsUrl.trim();
  } else {
    currentWsUrl = DEFAULT_WS_URL;
  }
  currentAuthToken = typeof stored.authToken === "string" ? stored.authToken.trim() : "";
  autoStartEnabled = stored.autoStart !== false;
  return { wsUrl: currentWsUrl, authToken: currentAuthToken, autoStart: autoStartEnabled };
}

function sendNativeHostRequest(payload) {
  return new Promise((resolve) => {
    if (!chrome.runtime?.sendNativeMessage) {
      resolve({ ok: false, notInstalled: true, error: "Native Messaging API unavailable" });
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (response) => {
        const runtimeErr = chrome.runtime.lastError;
        if (runtimeErr) {
          const msg = runtimeErr.message || String(runtimeErr);
          const notInstalled =
            msg.includes("not found") ||
            msg.includes("forbidden") ||
            msg.includes("exited") ||
            msg.includes("Access to the specified native messaging host");
          resolve({ ok: false, notInstalled, error: msg });
          return;
        }
        resolve(response || { ok: false, error: "Empty response from native host" });
      });
    } catch (err) {
      resolve({ ok: false, notInstalled: true, error: err?.message || String(err) });
    }
  });
}

async function queryNativeHostStatus() {
  await loadConfig();
  const res = await sendNativeHostRequest({
    action: "status",
    wsUrl: currentWsUrl,
    authToken: currentAuthToken,
  });
  if (res.notInstalled) {
    nativeHostState = {
      installed: false,
      checked: true,
      running: false,
      pid: null,
      mcpConfig: null,
      httpMcpUrl: null,
      error: res.error || null,
    };
  } else {
    nativeHostState = {
      installed: true,
      checked: true,
      running: Boolean(res.running),
      pid: res.pid ?? null,
      mcpConfig: res.mcpConfig || null,
      httpMcpUrl: res.httpMcpUrl || null,
      error: res.ok ? null : res.error || null,
    };
  }
  return nativeHostState;
}

async function startLocalDaemonAndConnect() {
  await loadConfig();
  manuallyStopped = false;
  const res = await sendNativeHostRequest({
    action: "start",
    wsUrl: currentWsUrl,
    authToken: currentAuthToken,
  });
  if (res.notInstalled) {
    nativeHostState = {
      ...nativeHostState,
      installed: false,
      checked: true,
      running: false,
      error: res.error || "Native host not installed",
    };
    return { ok: false, notInstalled: true, error: res.error };
  }
  if (!res.ok) {
    nativeHostState = {
      ...nativeHostState,
      installed: true,
      checked: true,
      running: false,
      error: res.error || "Failed to start local daemon",
    };
    return { ok: false, error: res.error || "Failed to start local daemon" };
  }
  nativeHostState = {
    installed: true,
    checked: true,
    running: true,
    pid: res.pid ?? null,
    mcpConfig: res.mcpConfig || null,
    httpMcpUrl: res.httpMcpUrl || null,
    error: null,
  };
  const conn = await connectWebSocket(true);
  return { ok: true, ...conn, pid: res.pid, running: true };
}

async function stopLocalDaemon() {
  await loadConfig();
  manuallyStopped = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    try {
      ws.close(1000, "Stopped by user");
    } catch {
      // Ignore
    }
    ws = null;
  }
  stopHeartbeat();

  const res = await sendNativeHostRequest({
    action: "stop",
    wsUrl: currentWsUrl,
    authToken: currentAuthToken,
  });
  nativeHostState = {
    ...nativeHostState,
    installed: !res.notInstalled,
    checked: true,
    running: Boolean(res.running),
    pid: res.running ? nativeHostState.pid : null,
    error: res.ok ? null : res.error || null,
  };
  lastError = null;
  return res;
}

async function maybeAutoStartOnBoot() {
  await loadConfig();
  if (manuallyStopped) return;
  const conn = await connectWebSocket(false);
  if (conn.connected) return;
  if (!autoStartEnabled) return;
  const hostStatus = await queryNativeHostStatus();
  if (hostStatus.installed && !hostStatus.running) {
    await startLocalDaemonAndConnect();
  }
}

function buildEffectiveWsUrl(baseUrl, authToken) {
  if (!authToken) return baseUrl;
  try {
    const parsed = new URL(baseUrl);
    parsed.searchParams.set("token", authToken);
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

function sendWsJson(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    lastError = err?.message || String(err);
    return false;
  }
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      sendWsJson({ type: "ping", ts: Date.now() });
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function clearAuthAckTimer() {
  if (authAckTimer) {
    clearTimeout(authAckTimer);
    authAckTimer = null;
  }
}

function scheduleReconnect() {
  if (manuallyStopped) return;
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(RECONNECT_MAX_MS, reconnectDelayMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

function connectWebSocket(force = false) {
  return new Promise(async (resolve) => {
    await loadConfig();

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      if (!force) {
        resolve({
          connected: ws.readyState === WebSocket.OPEN,
          wsUrl: currentWsUrl,
          authEnabled: Boolean(currentAuthToken),
          serverVerified,
          error: lastError,
        });
        return;
      }
      try {
        ws.close(1000, "Manual reconnect");
      } catch {
        // Ignore
      }
      ws = null;
    }

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    clearAuthAckTimer();
    serverVerified = false;
    pendingAuthNonce = null;

    const effectiveUrl = buildEffectiveWsUrl(currentWsUrl, currentAuthToken);

    let socket;
    try {
      socket = new WebSocket(effectiveUrl);
    } catch (err) {
      lastError = err?.message || String(err);
      scheduleReconnect();
      resolve({
        connected: false,
        wsUrl: currentWsUrl,
        authEnabled: Boolean(currentAuthToken),
        serverVerified: false,
        error: lastError,
      });
      return;
    }

    ws = socket;
    let settled = false;
    const finishAttempt = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(attemptTimer);
      resolve(result);
    };

    const attemptTimer = setTimeout(() => {
      finishAttempt({
        connected: ws !== null && ws.readyState === WebSocket.OPEN && (!currentAuthToken || serverVerified),
        wsUrl: currentWsUrl,
        authEnabled: Boolean(currentAuthToken),
        serverVerified,
        error: lastError || "Connection attempt timed out",
      });
    }, 2_000);

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      reconnectDelayMs = RECONNECT_MIN_MS;
      lastConnectedAt = Date.now();
      lastError = null;
      pendingAuthNonce = currentAuthToken ? generateNonce() : null;
      serverVerified = !currentAuthToken;

      sendWsJson({
        type: "hello",
        client: "gemini-mcp-bridge-extension",
        version: chrome.runtime.getManifest().version,
        nonce: pendingAuthNonce || undefined,
      });

      if (currentAuthToken) {
        clearAuthAckTimer();
        authAckTimer = setTimeout(() => {
          if (ws !== socket || serverVerified) return;
          lastError = "Server failed mutual auth handshake (missing or invalid hello_ack)";
          try {
            socket.close(4002, "Server auth verification failed");
          } catch {
            // Ignore
          }
        }, 4_000);
      }

      startHeartbeat();
      finishAttempt({
        connected: true,
        wsUrl: currentWsUrl,
        authEnabled: Boolean(currentAuthToken),
        serverVerified,
        error: null,
      });
    });

    socket.addEventListener("message", (event) => {
      if (ws !== socket) return;
      handleWsMessage(socket, event.data);
    });

    socket.addEventListener("close", (event) => {
      if (ws !== socket) return;
      ws = null;
      serverVerified = false;
      pendingAuthNonce = null;
      clearAuthAckTimer();
      stopHeartbeat();
      if (event.code === 4001) {
        lastError = "Authentication rejected by MCP server (check auth token)";
      } else if (event.code === 4003) {
        lastError = "Connection rejected by MCP server (forbidden origin)";
      } else if (event.code !== 1000 && !lastError) {
        lastError = `Cannot reach ${currentWsUrl} (code ${event.code}). Is the MCP server running?`;
      }
      failAllPending(`WebSocket closed (code ${event.code})`);
      scheduleReconnect();
      finishAttempt({
        connected: false,
        wsUrl: currentWsUrl,
        authEnabled: Boolean(currentAuthToken),
        serverVerified: false,
        error: lastError,
      });
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      lastError = `Cannot reach ${currentWsUrl}. Is the MCP server running?`;
    });
  });
}

function clearPendingEntry(requestId) {
  const entry = pendingRequests.get(requestId);
  if (!entry) return null;
  clearTimeout(entry.timer);
  if (entry.tickTimer) {
    clearInterval(entry.tickTimer);
  }
  pendingRequests.delete(requestId);
  return entry;
}

function failAllPending(reason) {
  if (pendingRequests.size > 0) {
    console.warn("Cleared pending requests:", reason);
  }
  for (const requestId of Array.from(pendingRequests.keys())) {
    clearPendingEntry(requestId);
  }
}

function serializeTabs(tabs, site) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  return tabs.map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    active: t.active,
    site,
    conversationId: cfg.extractConversationId(t.url),
  }));
}

async function querySiteTabs(site) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  return chrome.tabs.query({ url: cfg.urlPatterns });
}

function tabMatchesSite(tab, site) {
  const url = String(tab?.url || "");
  if (site === "chatgpt") {
    return url.startsWith("https://chatgpt.com/") || url.startsWith("https://chat.openai.com/");
  }
  return url.startsWith("https://gemini.google.com/");
}

async function handleWsMessage(socket, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (msg.type === "hello_ack") {
    if (currentAuthToken) {
      const expected = pendingAuthNonce
        ? await sha256Hex(`${currentAuthToken}:${pendingAuthNonce}`)
        : "";
      if (!msg.serverProof || msg.serverProof !== expected) {
        lastError = "Server proof mismatch during mutual auth handshake";
        clearAuthAckTimer();
        try {
          socket.close(4002, "Server proof mismatch");
        } catch {
          // Ignore
        }
        return;
      }
    }
    serverVerified = true;
    clearAuthAckTimer();
    return;
  }

  if (msg.type === "ping") {
    sendWsJson({ type: "pong", ts: msg.ts ?? Date.now() });
    return;
  }

  if (msg.type === "pong") {
    lastPongAt = Date.now();
    return;
  }

  // Block commands until mutual auth completes when auth token is set
  if (currentAuthToken && !serverVerified) {
    if (msg.id) {
      sendWsJson({
        id: msg.id,
        type: "result",
        ok: false,
        error: "Refusing command before mutual authentication completed",
      });
    }
    return;
  }

  if (msg.type === "get_status" || msg.type === "list_conversations") {
    try {
      const siteFilter = msg.payload?.site || "all";
      const [geminiTabs, chatgptTabs] = await Promise.all([
        siteFilter === "chatgpt" ? Promise.resolve([]) : querySiteTabs("gemini"),
        siteFilter === "gemini" ? Promise.resolve([]) : querySiteTabs("chatgpt"),
      ]);
      sendWsJson({
        id: msg.id,
        type: "result",
        ok: true,
        data: {
          extensionConnected: true,
          authEnabled: Boolean(currentAuthToken),
          geminiTabs: serializeTabs(geminiTabs, "gemini"),
          chatgptTabs: serializeTabs(chatgptTabs, "chatgpt"),
        },
      });
    } catch (err) {
      sendWsJson({
        id: msg.id,
        type: "result",
        ok: false,
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (msg.type === "read_conversation") {
    await handleReadConversation(msg.id, msg.payload || {});
    return;
  }

  if (msg.type === "query_gemini" || msg.type === "query_chatgpt") {
    const site = msg.type === "query_chatgpt" ? "chatgpt" : "gemini";
    await handleSiteQuery(msg.id, site, msg.payload || {});
  }
}

async function resolveTargetTab(site, options = {}) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  const focusTab = Boolean(options.focusTab);

  // 1. Exact tabId targeting
  if (typeof options.tabId === "number") {
    let exactTab;
    try {
      exactTab = await chrome.tabs.get(options.tabId);
    } catch {
      throw new Error(`Tab ${options.tabId} was not found`);
    }
    if (!tabMatchesSite(exactTab, site) || !cfg.isEligibleTab(exactTab)) {
      throw new Error(`Tab ${options.tabId} is not an eligible ${cfg.label} tab (${exactTab.url || "unknown"})`);
    }
    return exactTab;
  }

  // 2. Exact conversationId targeting
  if (typeof options.conversationId === "string" && options.conversationId.trim()) {
    const targetCid = options.conversationId.trim();
    const allTabs = await querySiteTabs(site);
    const matched = allTabs.find(
      (t) => t.id != null && cfg.isEligibleTab(t) && cfg.extractConversationId(t.url) === targetCid
    );
    if (matched) {
      return matched;
    }
    const targetUrl = cfg.buildConversationUrl(targetCid);
    const created = await chrome.tabs.create({ url: targetUrl, active: focusTab });
    await waitForTabComplete(created.id, 30_000);
    await new Promise((r) => setTimeout(r, 1_000));
    return chrome.tabs.get(created.id).catch(() => created);
  }

  // 3. Fallback: active eligible tab -> any eligible tab -> create new tab
  const activeTabs = await chrome.tabs.query({
    url: cfg.urlPatterns,
    active: true,
    lastFocusedWindow: true,
  });
  const eligibleActive = activeTabs.find((t) => t.id != null && cfg.isEligibleTab(t));
  if (eligibleActive) {
    return eligibleActive;
  }

  const allTabs = await chrome.tabs.query({ url: cfg.urlPatterns });
  const eligibleAny = allTabs.find((t) => t.id != null && cfg.isEligibleTab(t));
  if (eligibleAny) {
    return eligibleAny;
  }

  const created = await chrome.tabs.create({ url: cfg.defaultUrl, active: focusTab });
  await waitForTabComplete(created.id, 30_000);
  return chrome.tabs.get(created.id).catch(() => created);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("Timed out waiting for tab to finish loading"));
    }, timeoutMs);

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      })
      .catch(() => {});
  });
}

async function sendToContentWithInjection(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const msg = err?.message || String(err);
    if (!msg.includes("Receiving end does not exist") && !msg.includes("Could not establish connection")) {
      throw err;
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

async function navigateAndWait(tabId, url, focusTab = false, timeoutMs = 30_000) {
  const updateProps = focusTab ? { url, active: true } : { url };
  await chrome.tabs.update(tabId, updateProps);
  await new Promise((r) => setTimeout(r, 300));
  await waitForTabComplete(tabId, timeoutMs);
  await new Promise((r) => setTimeout(r, 1_000));
}

async function handleReadConversation(requestId, payload) {
  const site = payload.site === "chatgpt" ? "chatgpt" : "gemini";
  const cfg = SITE_CONFIG[site];
  const focusTab = Boolean(payload.focusTab);

  try {
    const tab = await resolveTargetTab(site, {
      tabId: payload.tabId,
      conversationId: payload.conversationId,
      focusTab,
    });
    if (!tab || tab.id == null) {
      throw new Error(`Could not locate a ${cfg.label} tab`);
    }
    if (focusTab && !tab.active) {
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    }

    const res = await sendToContentWithInjection(tab.id, {
      type: "read_conversation",
      payload: {
        site,
        includeThoughts: payload.includeThoughts !== false,
        format: payload.format || "markdown",
      },
    });

    if (!res?.ok) {
      throw new Error(res?.error || `Failed to read ${cfg.label} conversation`);
    }

    const latestTab = await chrome.tabs.get(tab.id).catch(() => tab);
    sendWsJson({
      id: requestId,
      type: "result",
      ok: true,
      data: {
        ...res.data,
        site,
        tabId: tab.id,
        title: latestTab.title || res.data?.title || "",
        url: latestTab.url || res.data?.url || "",
        conversationId: cfg.extractConversationId(latestTab.url || res.data?.url),
      },
    });
  } catch (err) {
    sendWsJson({
      id: requestId,
      type: "result",
      ok: false,
      error: err?.message || String(err),
    });
  }
}

async function handleSiteQuery(requestId, site, payload) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  const timeoutMs = Number(payload.timeoutMs) || 120_000;
  const focusTab = Boolean(payload.focusTab) || Boolean(payload.confirmBeforeSend);

  try {
    const tab = await resolveTargetTab(site, {
      tabId: payload.tabId,
      conversationId: payload.conversationId,
      focusTab,
    });
    if (!tab || tab.id == null) {
      throw new Error(`Could not locate or create a ${cfg.label} tab`);
    }

    // Only activate tab if explicitly requested (or confirmBeforeSend needs user interaction)
    if (focusTab && !tab.active) {
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    }

    if (payload.newChat && !payload.conversationId && tab.url !== cfg.defaultUrl) {
      await navigateAndWait(tab.id, cfg.defaultUrl, focusTab, 30_000);
    }

    const timer = setTimeout(() => {
      if (!pendingRequests.has(requestId)) return;
      clearPendingEntry(requestId);
      sendWsJson({
        id: requestId,
        type: "result",
        ok: false,
        error: `Timed out after ${timeoutMs}ms waiting for ${cfg.label} content script response`,
      });
    }, timeoutMs);

    // Background-driven poll tick prevents Chrome background-tab timer throttling from stalling queries
    const tickTimer = setInterval(() => {
      if (!pendingRequests.has(requestId)) return;
      chrome.tabs.sendMessage(tab.id, { type: "query_poll_tick", requestId }).catch(() => {});
    }, QUERY_TICK_INTERVAL_MS);

    pendingRequests.set(requestId, { tabId: tab.id, timer, tickTimer, site });

    const ack = await sendToContentWithInjection(tab.id, {
      type: "execute_query",
      requestId,
      payload: { ...payload, site },
    });

    if (!ack?.accepted) {
      clearPendingEntry(requestId);
      throw new Error(ack?.error || `Content script did not accept ${cfg.label} query`);
    }
  } catch (err) {
    clearPendingEntry(requestId);
    sendWsJson({
      id: requestId,
      type: "result",
      ok: false,
      error: err?.message || String(err),
    });
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "gemini_response" || message?.type === "bridge_response") {
    const entry = clearPendingEntry(message.requestId);
    const site = entry?.site || message.data?.site || "gemini";
    const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
    const enrichedData =
      message.ok && message.data
        ? {
            ...message.data,
            tabId: sender?.tab?.id ?? entry?.tabId,
            conversationId:
              message.data.conversationId ?? cfg.extractConversationId(message.data.url || sender?.tab?.url),
          }
        : message.data;

    sendWsJson({
      id: message.requestId,
      type: "result",
      ok: Boolean(message.ok),
      data: enrichedData,
      error: message.error,
    });
    sendResponse({ received: true });
    return false;
  }

  if (message?.type === "popup_get_state") {
    Promise.all([querySiteTabs("gemini"), querySiteTabs("chatgpt"), queryNativeHostStatus()])
      .then(([geminiTabs, chatgptTabs, hostStatus]) => {
        sendResponse({
          wsUrl: currentWsUrl,
          authToken: currentAuthToken,
          authEnabled: Boolean(currentAuthToken),
          autoStart: autoStartEnabled,
          manuallyStopped,
          extensionId: chrome.runtime.id,
          nativeHostInstalled: hostStatus.installed,
          daemonRunning: hostStatus.running,
          daemonPid: hostStatus.pid,
          mcpConfig: hostStatus.mcpConfig,
          httpMcpUrl: hostStatus.httpMcpUrl,
          serverVerified,
          connected: ws !== null && ws.readyState === WebSocket.OPEN && (!currentAuthToken || serverVerified),
          readyState: ws ? ws.readyState : WebSocket.CLOSED,
          lastConnectedAt,
          lastPongAt,
          lastError,
          pendingCount: pendingRequests.size,
          geminiTabs: serializeTabs(geminiTabs, "gemini"),
          chatgptTabs: serializeTabs(chatgptTabs, "chatgpt"),
        });
      })
      .catch((err) => {
        sendResponse({ error: err?.message || String(err) });
      });
    return true;
  }

  if (message?.type === "popup_start_server") {
    startLocalDaemonAndConnect().then((result) => sendResponse(result));
    return true;
  }

  if (message?.type === "popup_stop_server") {
    stopLocalDaemon().then((result) => sendResponse(result));
    return true;
  }

  if (message?.type === "popup_set_auto_start") {
    autoStartEnabled = Boolean(message.autoStart);
    chrome.storage.local.set({ autoStart: autoStartEnabled }).then(() => {
      sendResponse({ ok: true, autoStart: autoStartEnabled });
    });
    return true;
  }

  if (message?.type === "popup_reconnect") {
    manuallyStopped = false;
    connectWebSocket(true).then((result) => sendResponse({ ok: true, ...result }));
    return true;
  }

  if (message?.type === "popup_set_ws_url" || message?.type === "popup_set_config") {
    const nextUrl = typeof message.wsUrl === "string" ? message.wsUrl.trim() : currentWsUrl;
    const nextToken =
      typeof message.authToken === "string" ? message.authToken.trim() : currentAuthToken;

    if (!nextUrl.startsWith("ws://") && !nextUrl.startsWith("wss://")) {
      sendResponse({ ok: false, error: "WebSocket URL must start with ws:// or wss://" });
      return false;
    }
    chrome.storage.local.set({ wsUrl: nextUrl, authToken: nextToken }).then(() => {
      currentWsUrl = nextUrl;
      currentAuthToken = nextToken;
      connectWebSocket(true).then((result) => sendResponse({ ok: true, ...result }));
    });
    return true;
  }

  if (message?.type === "popup_open_site" || message?.type === "popup_open_gemini") {
    const site = message.site === "chatgpt" ? "chatgpt" : "gemini";
    resolveTargetTab(site, { focusTab: true })
      .then(async (tab) => {
        if (!tab || tab.id == null) {
          sendResponse({ ok: false, error: `Could not open ${site} tab` });
          return;
        }
        const alreadyActive = Boolean(tab.active);
        if (tab.windowId != null) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
        await chrome.tabs.update(tab.id, { active: true });
        sendResponse({ ok: true, alreadyActive, tabId: tab.id, site });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [requestId, entry] of Array.from(pendingRequests.entries())) {
    if (entry.tabId === tabId) {
      clearPendingEntry(requestId);
      sendWsJson({
        id: requestId,
        type: "result",
        ok: false,
        error: `${SITE_CONFIG[entry.site]?.label || "Target"} tab was closed before generation completed`,
      });
    }
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (manuallyStopped) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connectWebSocket();
  } else {
    sendWsJson({ type: "ping", ts: Date.now() });
  }
});

function ensureKeepaliveAlarm() {
  chrome.alarms.get(KEEPALIVE_ALARM, (existing) => {
    if (!existing) {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
    }
  });
}

chrome.runtime.onInstalled.addListener(() => {
  ensureKeepaliveAlarm();
  maybeAutoStartOnBoot();
});

chrome.runtime.onStartup.addListener(() => {
  ensureKeepaliveAlarm();
  maybeAutoStartOnBoot();
});

ensureKeepaliveAlarm();
maybeAutoStartOnBoot();
