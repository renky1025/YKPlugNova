#!/opt/homebrew/bin/node
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST_VERSION = "1.3.0";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const DAEMON_ENTRY = path.resolve(PROJECT_ROOT, "mcp-server/dist/src/daemon.js");
const STDIO_ENTRY = path.resolve(PROJECT_ROOT, "mcp-server/dist/src/index.js");
const STATE_DIR = path.join(os.homedir(), ".gemini-mcp-bridge");
const STATE_FILE = path.join(STATE_DIR, "daemon.json");
const LOG_FILE = path.join(STATE_DIR, "daemon.log");

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function readState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeState(state) {
  ensureStateDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
}

function clearState() {
  try {
    fs.unlinkSync(STATE_FILE);
  } catch {
    // Ignore
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeHealth(host, port, timeoutMs = 1_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function buildMcpConfig({ host, port, authToken }) {
  const env = {
    GEMINI_BRIDGE_HOST: host,
    GEMINI_BRIDGE_PORT: String(port),
  };
  if (authToken) {
    env.GEMINI_BRIDGE_TOKEN = authToken;
  }
  return {
    mcpServers: {
      "gemini-bridge": {
        command: process.execPath,
        args: [STDIO_ENTRY],
        env,
      },
    },
  };
}

function parseHostPort(msg) {
  let host = typeof msg.host === "string" && msg.host.trim() ? msg.host.trim() : "127.0.0.1";
  let port = Number(msg.port) || 8085;
  if (typeof msg.wsUrl === "string" && msg.wsUrl.trim()) {
    try {
      const parsed = new URL(msg.wsUrl.trim());
      if (parsed.hostname) host = parsed.hostname;
      if (parsed.port) port = Number(parsed.port);
    } catch {
      // Fall back to defaults
    }
  }
  const authToken = typeof msg.authToken === "string" ? msg.authToken.trim() : "";
  return { host, port, authToken };
}

async function handleStatus(msg) {
  const { host, port, authToken } = parseHostPort(msg);
  const health = await probeHealth(host, port);
  const saved = readState();
  const running = Boolean(health);
  const pid = health?.pid ?? (running ? saved?.pid : null);

  return {
    ok: true,
    hostVersion: HOST_VERSION,
    running,
    pid,
    host,
    port,
    mode: health?.mode || null,
    authEnabled: Boolean(health?.authEnabled),
    extensionConnected: Boolean(health?.extensionConnected),
    httpMcpUrl: `http://${host}:${port}/mcp`,
    mcpConfig: buildMcpConfig({ host, port, authToken }),
    logFile: LOG_FILE,
  };
}

async function handleStart(msg) {
  const { host, port, authToken } = parseHostPort(msg);

  if (!fs.existsSync(DAEMON_ENTRY)) {
    return {
      ok: false,
      error: `Daemon build missing at ${DAEMON_ENTRY}. Run "npm run build" in mcp-server first.`,
    };
  }

  const already = await probeHealth(host, port);
  if (already) {
    return {
      ok: true,
      hostVersion: HOST_VERSION,
      running: true,
      alreadyRunning: true,
      pid: already.pid ?? null,
      host,
      port,
      authEnabled: Boolean(already.authEnabled),
      httpMcpUrl: `http://${host}:${port}/mcp`,
      mcpConfig: buildMcpConfig({ host, port, authToken }),
      logFile: LOG_FILE,
    };
  }

  ensureStateDir();
  const logFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [DAEMON_ENTRY], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      GEMINI_BRIDGE_HOST: host,
      GEMINI_BRIDGE_PORT: String(port),
      GEMINI_BRIDGE_TOKEN: authToken,
    },
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + 5_000;
  let health = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    health = await probeHealth(host, port, 800);
    if (health) break;
    if (!isPidAlive(child.pid)) break;
  }

  if (!health) {
    return {
      ok: false,
      error: `Daemon failed to start on ${host}:${port}. Check log: ${LOG_FILE}`,
      logFile: LOG_FILE,
    };
  }

  writeState({
    pid: health.pid ?? child.pid,
    host,
    port,
    authEnabled: Boolean(authToken),
    startedAt: new Date().toISOString(),
  });

  return {
    ok: true,
    hostVersion: HOST_VERSION,
    running: true,
    pid: health.pid ?? child.pid,
    host,
    port,
    authEnabled: Boolean(health.authEnabled),
    httpMcpUrl: `http://${host}:${port}/mcp`,
    mcpConfig: buildMcpConfig({ host, port, authToken }),
    logFile: LOG_FILE,
  };
}

async function handleStop(msg) {
  const { host, port, authToken } = parseHostPort(msg);
  const saved = readState();

  // 1. Try graceful HTTP shutdown first
  const headers = {};
  if (authToken) headers["x-bridge-token"] = authToken;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_500);
    await fetch(`http://${host}:${port}/shutdown`, {
      method: "POST",
      headers,
      signal: controller.signal,
    }).catch(() => {});
    clearTimeout(timer);
  } catch {
    // Fall back to SIGTERM
  }

  // 2. Fallback to SIGTERM on recorded PID
  if (saved?.pid && isPidAlive(saved.pid)) {
    try {
      process.kill(saved.pid, "SIGTERM");
    } catch {
      // Ignore
    }
  }

  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const alive = await probeHealth(host, port, 400);
    if (!alive) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  clearState();
  const stillRunning = Boolean(await probeHealth(host, port, 400));
  return {
    ok: !stillRunning,
    running: stillRunning,
    error: stillRunning ? `Process on ${host}:${port} did not stop (may be owned by another client)` : undefined,
  };
}

function sendNativeResponse(payload) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(jsonBuf.length, 0);
  process.stdout.write(lenBuf);
  process.stdout.write(jsonBuf);
}

async function dispatch(msg) {
  try {
    switch (msg?.action) {
      case "ping":
      case "status":
        return await handleStatus(msg);
      case "start":
        return await handleStart(msg);
      case "stop":
        return await handleStop(msg);
      case "get_mcp_config": {
        const { host, port, authToken } = parseHostPort(msg);
        return {
          ok: true,
          httpMcpUrl: `http://${host}:${port}/mcp`,
          mcpConfig: buildMcpConfig({ host, port, authToken }),
        };
      }
      default:
        return { ok: false, error: `Unknown native host action: ${String(msg?.action)}` };
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

// Read length-prefixed Native Messaging frames from stdin
let buffer = Buffer.alloc(0);
let inFlight = 0;
let stdinEnded = false;

function maybeExit() {
  if (stdinEnded && inFlight === 0) {
    process.exit(0);
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const msgLen = buffer.readUInt32LE(0);
    if (buffer.length < 4 + msgLen) break;
    const raw = buffer.subarray(4, 4 + msgLen).toString("utf8");
    buffer = buffer.subarray(4 + msgLen);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendNativeResponse({ ok: false, error: "Malformed JSON message" });
      continue;
    }
    inFlight += 1;
    dispatch(parsed)
      .then((result) => {
        sendNativeResponse(result);
      })
      .finally(() => {
        inFlight -= 1;
        maybeExit();
      });
  }
});

process.stdin.on("end", () => {
  stdinEnded = true;
  maybeExit();
});
