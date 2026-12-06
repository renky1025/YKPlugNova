const badgeEl = document.getElementById("status-badge");
const statusDetailEl = document.getElementById("status-detail");
const toggleServerBtn = document.getElementById("toggle-server-btn");
const copyConfigBtn = document.getElementById("copy-config-btn");
const autostartRow = document.getElementById("autostart-row");
const autostartCheckbox = document.getElementById("autostart-checkbox");
const setupCard = document.getElementById("setup-card");
const installCmdText = document.getElementById("install-cmd-text");
const copyInstallBtn = document.getElementById("copy-install-btn");
const reconnectBtn = document.getElementById("reconnect-btn");
const wsUrlInput = document.getElementById("ws-url");
const authTokenInput = document.getElementById("auth-token");
const saveBtn = document.getElementById("save-btn");
const geminiTabCountEl = document.getElementById("gemini-tab-count");
const chatgptTabCountEl = document.getElementById("chatgpt-tab-count");
const pendingCountEl = document.getElementById("pending-count");
const extensionIdEl = document.getElementById("extension-id");
const lastPongEl = document.getElementById("last-pong");
const openGeminiBtn = document.getElementById("open-gemini-btn");
const openChatgptBtn = document.getElementById("open-chatgpt-btn");
const feedbackEl = document.getElementById("action-feedback");

let busy = false;
let latestState = null;

function formatTime(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString();
}

function setFeedback(text, kind = "") {
  feedbackEl.textContent = text;
  feedbackEl.className = kind ? `feedback ${kind}` : "feedback";
}

function buildFallbackMcpConfig(state) {
  let host = "127.0.0.1";
  let port = "8085";
  try {
    const parsed = new URL(state?.wsUrl || "ws://127.0.0.1:8085");
    if (parsed.hostname) host = parsed.hostname;
    if (parsed.port) port = parsed.port;
  } catch {
    // Keep defaults
  }
  const env = {
    GEMINI_BRIDGE_HOST: host,
    GEMINI_BRIDGE_PORT: port,
  };
  if (state?.authToken) {
    env.GEMINI_BRIDGE_TOKEN = state.authToken;
  }
  return {
    mcpServers: {
      "gemini-bridge": {
        command: "node",
        args: ["/path/to/gemini-mcp-bridge/mcp-server/dist/src/index.js"],
        env,
      },
    },
  };
}

function renderState(state) {
  latestState = state;

  if (document.activeElement !== wsUrlInput) {
    wsUrlInput.value = state.wsUrl || "ws://127.0.0.1:8085";
  }
  if (document.activeElement !== authTokenInput) {
    authTokenInput.value = state.authToken || "";
  }
  autostartCheckbox.checked = state.autoStart !== false;
  extensionIdEl.textContent = state.extensionId || "-";

  const installCmd = `./gemini-mcp-bridge/native-host/install_host.sh ${state.extensionId || ""}`.trim();
  installCmdText.textContent = installCmd;

  if (state.nativeHostInstalled) {
    setupCard.classList.add("hidden");
    autostartRow.classList.remove("hidden");
    toggleServerBtn.classList.remove("hidden");
  } else {
    setupCard.classList.remove("hidden");
    autostartRow.classList.add("hidden");
    toggleServerBtn.classList.add("hidden");
  }

  if (state.connected) {
    badgeEl.textContent = state.authEnabled ? "Running (Auth)" : "Running";
    badgeEl.className = "badge badge-online";
    const pidText = state.daemonPid ? ` · PID ${state.daemonPid}` : "";
    statusDetailEl.textContent = `Connected to ${state.wsUrl}${pidText}`;

    toggleServerBtn.textContent = "Stop Server";
    toggleServerBtn.className = "danger flex-1";
  } else if (state.nativeHostInstalled) {
    badgeEl.textContent = "Stopped";
    badgeEl.className = "badge badge-standby";
    statusDetailEl.textContent = "Local bridge server is stopped. Click Start Server to launch.";

    toggleServerBtn.textContent = "Start Server";
    toggleServerBtn.className = "primary flex-1";
  } else {
    badgeEl.textContent = "Standby";
    badgeEl.className = "badge badge-standby";
    statusDetailEl.textContent = "Waiting for an MCP client, or finish 1-time setup below for 1-click Start.";
  }

  geminiTabCountEl.textContent = String((state.geminiTabs || []).length);
  chatgptTabCountEl.textContent = String((state.chatgptTabs || []).length);
  pendingCountEl.textContent = String(state.pendingCount ?? 0);
  lastPongEl.textContent = formatTime(state.lastPongAt);
}

async function refreshState() {
  if (busy) return;
  try {
    const state = await chrome.runtime.sendMessage({ type: "popup_get_state" });
    if (!state || state.error) {
      statusDetailEl.textContent = state?.error || "Failed to read extension state";
      return;
    }
    renderState(state);
  } catch (err) {
    statusDetailEl.textContent = err?.message || "Extension background worker unavailable";
  }
}

toggleServerBtn.addEventListener("click", async () => {
  if (!latestState?.nativeHostInstalled) return;
  const stopping = Boolean(latestState.connected || latestState.daemonRunning);
  busy = true;
  toggleServerBtn.disabled = true;
  toggleServerBtn.textContent = stopping ? "Stopping..." : "Starting...";
  setFeedback(stopping ? "Stopping local bridge server..." : "Starting local bridge server...");

  try {
    const res = await chrome.runtime.sendMessage({
      type: stopping ? "popup_stop_server" : "popup_start_server",
    });
    if (stopping) {
      if (res?.ok) {
        setFeedback("Local bridge server stopped.", "ok");
      } else {
        setFeedback(res?.error || "Could not stop server.", "err");
      }
    } else if (res?.ok && res?.connected) {
      setFeedback(`Server started and connected (PID ${res.pid || "-"}).`, "ok");
    } else if (res?.ok) {
      setFeedback("Server started; connecting...", "ok");
    } else {
      setFeedback(res?.error || "Failed to start server.", "err");
    }
  } catch (err) {
    setFeedback(err?.message || "Server action failed.", "err");
  } finally {
    toggleServerBtn.disabled = false;
    busy = false;
    await refreshState();
  }
});

autostartCheckbox.addEventListener("change", async () => {
  try {
    await chrome.runtime.sendMessage({
      type: "popup_set_auto_start",
      autoStart: autostartCheckbox.checked,
    });
    setFeedback(
      autostartCheckbox.checked ? "Auto-start enabled." : "Auto-start disabled.",
      "ok"
    );
  } catch (err) {
    setFeedback(err?.message || "Failed to update auto-start setting.", "err");
  }
});

copyConfigBtn.addEventListener("click", async () => {
  const cfg = latestState?.mcpConfig || buildFallbackMcpConfig(latestState);
  try {
    await navigator.clipboard.writeText(JSON.stringify(cfg, null, 2));
    setFeedback("Copied MCP client config JSON to clipboard.", "ok");
  } catch {
    setFeedback("Clipboard copy failed. Please copy from README.", "err");
  }
});

copyInstallBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(installCmdText.textContent || "");
    setFeedback("Copied 1-time install command. Run it in Terminal, then reopen popup.", "ok");
  } catch {
    setFeedback("Clipboard copy failed.", "err");
  }
});

saveBtn.addEventListener("click", async () => {
  busy = true;
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving...";
  setFeedback("Saving settings and reconnecting...");

  try {
    const res = await chrome.runtime.sendMessage({
      type: "popup_set_config",
      wsUrl: wsUrlInput.value,
      authToken: authTokenInput.value,
    });
    if (!res?.ok) {
      setFeedback(res?.error || "Invalid URL", "err");
    } else if (res.connected) {
      setFeedback(`Saved and connected to ${res.wsUrl}`, "ok");
    } else {
      setFeedback("Settings saved. Click Start Server to launch.", "ok");
    }
  } catch (err) {
    setFeedback(err?.message || "Failed to save settings", "err");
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
      setFeedback("No local MCP server listening yet.", "err");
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
setInterval(refreshState, 2500);
