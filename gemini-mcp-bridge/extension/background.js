const DEFAULT_WS_URL = "ws://127.0.0.1:8085";
const KEEPALIVE_ALARM = "gemini-bridge-keepalive";
const HEARTBEAT_INTERVAL_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 15_000;

const SITE_CONFIG = {
  gemini: {
    label: "Gemini",
    urlPatterns: ["https://gemini.google.com/*"],
    defaultUrl: "https://gemini.google.com/app",
    isEligibleTab: () => true,
  },
  chatgpt: {
    label: "ChatGPT",
    urlPatterns: ["https://chatgpt.com/*", "https://chat.openai.com/*"],
    defaultUrl: "https://chatgpt.com/",
    isEligibleTab: (tab) => !String(tab.url || "").includes("/share/"),
  },
};

let ws = null;
let currentWsUrl = DEFAULT_WS_URL;
let reconnectDelayMs = RECONNECT_MIN_MS;
let reconnectTimer = null;
let heartbeatTimer = null;
let lastConnectedAt = null;
let lastPongAt = null;
let lastError = null;

// Active query requests awaiting completion from content.js
const pendingRequests = new Map();

async function loadWsUrl() {
  const stored = await chrome.storage.local.get(["wsUrl"]);
  if (typeof stored.wsUrl === "string" && stored.wsUrl.trim()) {
    currentWsUrl = stored.wsUrl.trim();
  } else {
    currentWsUrl = DEFAULT_WS_URL;
  }
  return currentWsUrl;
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

function scheduleReconnect() {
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
    await loadWsUrl();

    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      if (!force) {
        resolve({ connected: ws.readyState === WebSocket.OPEN, wsUrl: currentWsUrl, error: lastError });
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

    let socket;
    try {
      socket = new WebSocket(currentWsUrl);
    } catch (err) {
      lastError = err?.message || String(err);
      scheduleReconnect();
      resolve({ connected: false, wsUrl: currentWsUrl, error: lastError });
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
        connected: ws !== null && ws.readyState === WebSocket.OPEN,
        wsUrl: currentWsUrl,
        error: lastError || "Connection attempt timed out",
      });
    }, 1_500);

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      reconnectDelayMs = RECONNECT_MIN_MS;
      lastConnectedAt = Date.now();
      lastError = null;
      sendWsJson({
        type: "hello",
        client: "gemini-mcp-bridge-extension",
        version: chrome.runtime.getManifest().version,
      });
      startHeartbeat();
      finishAttempt({ connected: true, wsUrl: currentWsUrl, error: null });
    });

    socket.addEventListener("message", (event) => {
      if (ws !== socket) return;
      handleWsMessage(event.data);
    });

    socket.addEventListener("close", (event) => {
      if (ws !== socket) return;
      ws = null;
      stopHeartbeat();
      if (event.code !== 1000) {
        lastError = `Cannot reach ${currentWsUrl} (code ${event.code}). Is the MCP server running?`;
      }
      failAllPending(`WebSocket closed (code ${event.code})`);
      scheduleReconnect();
      finishAttempt({ connected: false, wsUrl: currentWsUrl, error: lastError });
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      lastError = `Cannot reach ${currentWsUrl}. Is the MCP server running?`;
    });
  });
}

function failAllPending(reason) {
  if (pendingRequests.size > 0) {
    console.warn("Cleared pending requests:", reason);
  }
  for (const [requestId, entry] of pendingRequests.entries()) {
    clearTimeout(entry.timer);
    pendingRequests.delete(requestId);
  }
}

function serializeTabs(tabs) {
  return tabs.map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    active: t.active,
  }));
}

async function querySiteTabs(site) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  return chrome.tabs.query({ url: cfg.urlPatterns });
}

async function handleWsMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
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

  if (msg.type === "get_status") {
    try {
      const [geminiTabs, chatgptTabs] = await Promise.all([
        querySiteTabs("gemini"),
        querySiteTabs("chatgpt"),
      ]);
      sendWsJson({
        id: msg.id,
        type: "result",
        ok: true,
        data: {
          extensionConnected: true,
          geminiTabs: serializeTabs(geminiTabs),
          chatgptTabs: serializeTabs(chatgptTabs),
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

  if (msg.type === "query_gemini" || msg.type === "query_chatgpt") {
    const site = msg.type === "query_chatgpt" ? "chatgpt" : "gemini";
    await handleSiteQuery(msg.id, site, msg.payload || {});
  }
}

async function findOrCreateSiteTab(site) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;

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

  const created = await chrome.tabs.create({ url: cfg.defaultUrl, active: true });
  await waitForTabComplete(created.id, 30_000);
  return created;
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

async function navigateAndWait(tabId, url, timeoutMs = 30_000) {
  await chrome.tabs.update(tabId, { url, active: true });
  await new Promise((r) => setTimeout(r, 300));
  await waitForTabComplete(tabId, timeoutMs);
  await new Promise((r) => setTimeout(r, 1_000));
}

async function handleSiteQuery(requestId, site, payload) {
  const cfg = SITE_CONFIG[site] || SITE_CONFIG.gemini;
  const timeoutMs = Number(payload.timeoutMs) || 120_000;

  try {
    const tab = await findOrCreateSiteTab(site);
    if (!tab || tab.id == null) {
      throw new Error(`Could not locate or create a ${cfg.label} tab`);
    }

    // Ensure the target tab is active so Chrome does not throttle timers or DOM updates
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    }

    if (payload.newChat && tab.url !== cfg.defaultUrl) {
      await navigateAndWait(tab.id, cfg.defaultUrl, 30_000);
    }

    const timer = setTimeout(() => {
      if (!pendingRequests.has(requestId)) return;
      pendingRequests.delete(requestId);
      sendWsJson({
        id: requestId,
        type: "result",
        ok: false,
        error: `Timed out after ${timeoutMs}ms waiting for ${cfg.label} content script response`,
      });
    }, timeoutMs);

    pendingRequests.set(requestId, { tabId: tab.id, timer, site });

    const ack = await sendToContentWithInjection(tab.id, {
      type: "execute_query",
      requestId,
      payload: { ...payload, site },
    });

    if (!ack?.accepted) {
      const entry = pendingRequests.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingRequests.delete(requestId);
      }
      throw new Error(ack?.error || `Content script did not accept ${cfg.label} query`);
    }
  } catch (err) {
    const entry = pendingRequests.get(requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingRequests.delete(requestId);
    }
    sendWsJson({
      id: requestId,
      type: "result",
      ok: false,
      error: err?.message || String(err),
    });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "gemini_response" || message?.type === "bridge_response") {
    const entry = pendingRequests.get(message.requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingRequests.delete(message.requestId);
    }
    sendWsJson({
      id: message.requestId,
      type: "result",
      ok: Boolean(message.ok),
      data: message.data,
      error: message.error,
    });
    sendResponse({ received: true });
    return false;
  }

  if (message?.type === "popup_get_state") {
    Promise.all([querySiteTabs("gemini"), querySiteTabs("chatgpt")])
      .then(([geminiTabs, chatgptTabs]) => {
        sendResponse({
          wsUrl: currentWsUrl,
          connected: ws !== null && ws.readyState === WebSocket.OPEN,
          readyState: ws ? ws.readyState : WebSocket.CLOSED,
          lastConnectedAt,
          lastPongAt,
          lastError,
          pendingCount: pendingRequests.size,
          geminiTabs: serializeTabs(geminiTabs),
          chatgptTabs: serializeTabs(chatgptTabs),
        });
      })
      .catch((err) => {
        sendResponse({ error: err?.message || String(err) });
      });
    return true;
  }

  if (message?.type === "popup_reconnect") {
    connectWebSocket(true).then((result) => sendResponse({ ok: true, ...result }));
    return true;
  }

  if (message?.type === "popup_set_ws_url") {
    const nextUrl = typeof message.wsUrl === "string" ? message.wsUrl.trim() : "";
    if (!nextUrl.startsWith("ws://") && !nextUrl.startsWith("wss://")) {
      sendResponse({ ok: false, error: "WebSocket URL must start with ws:// or wss://" });
      return false;
    }
    chrome.storage.local.set({ wsUrl: nextUrl }).then(() => {
      currentWsUrl = nextUrl;
      connectWebSocket(true).then((result) => sendResponse({ ok: true, ...result }));
    });
    return true;
  }

  if (message?.type === "popup_open_site" || message?.type === "popup_open_gemini") {
    const site = message.site === "chatgpt" ? "chatgpt" : "gemini";
    findOrCreateSiteTab(site)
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
  for (const [requestId, entry] of pendingRequests.entries()) {
    if (entry.tabId === tabId) {
      clearTimeout(entry.timer);
      pendingRequests.delete(requestId);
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
  connectWebSocket();
});

chrome.runtime.onStartup.addListener(() => {
  ensureKeepaliveAlarm();
  connectWebSocket();
});

ensureKeepaliveAlarm();
connectWebSocket();
