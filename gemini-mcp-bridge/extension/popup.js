const badgeEl = document.getElementById("status-badge");
const wsUrlInput = document.getElementById("ws-url");
const saveBtn = document.getElementById("save-btn");
const statusDetailEl = document.getElementById("status-detail");
const geminiTabCountEl = document.getElementById("gemini-tab-count");
const chatgptTabCountEl = document.getElementById("chatgpt-tab-count");
const pendingCountEl = document.getElementById("pending-count");
const lastPongEl = document.getElementById("last-pong");
const reconnectBtn = document.getElementById("reconnect-btn");
const openGeminiBtn = document.getElementById("open-gemini-btn");
const openChatgptBtn = document.getElementById("open-chatgpt-btn");
const feedbackEl = document.getElementById("action-feedback");

let busy = false;

function formatTime(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString();
}

function setFeedback(text, kind = "") {
  feedbackEl.textContent = text;
  feedbackEl.className = kind ? `feedback ${kind}` : "feedback";
}

async function refreshState() {
  if (busy) return;
  try {
    const state = await chrome.runtime.sendMessage({ type: "popup_get_state" });
    if (!state || state.error) {
      statusDetailEl.textContent = state?.error || "Failed to read extension state";
      return;
    }

    if (document.activeElement !== wsUrlInput) {
      wsUrlInput.value = state.wsUrl || "ws://127.0.0.1:8085";
    }

    if (state.connected) {
      badgeEl.textContent = "Connected";
      badgeEl.className = "badge badge-online";
      statusDetailEl.textContent = `Connected since ${formatTime(state.lastConnectedAt)}`;
    } else {
      badgeEl.textContent = "Disconnected";
      badgeEl.className = "badge badge-offline";
      statusDetailEl.textContent = state.lastError || "Waiting for local MCP server...";
    }

    geminiTabCountEl.textContent = String((state.geminiTabs || []).length);
    chatgptTabCountEl.textContent = String((state.chatgptTabs || []).length);
    pendingCountEl.textContent = String(state.pendingCount ?? 0);
    lastPongEl.textContent = formatTime(state.lastPongAt);
  } catch (err) {
    statusDetailEl.textContent = err?.message || "Extension background worker unavailable";
  }
}

saveBtn.addEventListener("click", async () => {
  busy = true;
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving...";
  setFeedback("Saving WebSocket URL and connecting...");

  try {
    const res = await chrome.runtime.sendMessage({
      type: "popup_set_ws_url",
      wsUrl: wsUrlInput.value,
    });
    if (!res?.ok) {
      setFeedback(res?.error || "Invalid URL", "err");
    } else if (res.connected) {
      setFeedback(`Saved and connected to ${res.wsUrl}`, "ok");
    } else {
      setFeedback(`Saved (${formatTime(Date.now())}), but ${res.error || "server unreachable"}`, "err");
    }
  } catch (err) {
    setFeedback(err?.message || "Failed to save URL", "err");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save";
    busy = false;
    await refreshState();
  }
});

reconnectBtn.addEventListener("click", async () => {
  busy = true;
  reconnectBtn.disabled = true;
  reconnectBtn.textContent = "Connecting...";
  setFeedback(`Connecting to ${wsUrlInput.value.trim() || "ws://127.0.0.1:8085"}...`);

  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_reconnect" });
    if (res?.connected) {
      setFeedback(`Connected at ${formatTime(Date.now())}`, "ok");
    } else {
      setFeedback(`${formatTime(Date.now())}: ${res?.error || "Connection failed"}`, "err");
    }
  } catch (err) {
    setFeedback(err?.message || "Reconnect failed", "err");
  } finally {
    reconnectBtn.disabled = false;
    reconnectBtn.textContent = "Reconnect";
    busy = false;
    await refreshState();
  }
});

async function openSite(site, button, defaultLabel) {
  busy = true;
  button.disabled = true;
  button.textContent = "Opening...";

  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_open_site", site });
    if (!res?.ok) {
      setFeedback(res?.error || `Failed to open ${site}`, "err");
    } else if (res.alreadyActive) {
      setFeedback(`Already on active ${site === "chatgpt" ? "ChatGPT" : "Gemini"} tab`, "ok");
    } else {
      setFeedback(`Switched to ${site === "chatgpt" ? "ChatGPT" : "Gemini"} tab`, "ok");
      window.close();
    }
  } catch (err) {
    setFeedback(err?.message || `Failed to open ${site}`, "err");
  } finally {
    button.disabled = false;
    button.textContent = defaultLabel;
    busy = false;
    await refreshState();
  }
}

openGeminiBtn.addEventListener("click", () => openSite("gemini", openGeminiBtn, "Open Gemini"));
openChatgptBtn.addEventListener("click", () => openSite("chatgpt", openChatgptBtn, "Open ChatGPT"));

refreshState();
setInterval(refreshState, 2000);
