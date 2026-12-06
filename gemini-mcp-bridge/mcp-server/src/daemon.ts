#!/usr/bin/env node
import type { IncomingMessage, ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ExtensionBridge, SERVER_VERSION } from "./bridge.js";
import { createMcpServerForBridge } from "./index.js";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  type ServerCommandMessage,
} from "./protocol.js";

export interface CreateBridgeDaemonOptions {
  host?: string;
  port?: number;
  authToken?: string;
  allowedOrigins?: string[];
  heartbeatIntervalMs?: number;
  logger?: (message: string) => void;
  onShutdownRequested?: () => void;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function extractHeaderToken(req: IncomingMessage): string {
  const direct = req.headers["x-bridge-token"];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

/**
 * Create a standalone persistent HTTP + WebSocket + StreamableHTTP MCP daemon.
 */
export function createBridgeDaemon(options: CreateBridgeDaemonOptions = {}) {
  const host = options.host ?? process.env.GEMINI_BRIDGE_HOST ?? DEFAULT_BRIDGE_HOST;
  const port = options.port ?? Number(process.env.GEMINI_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  const authToken = (options.authToken ?? process.env.GEMINI_BRIDGE_TOKEN ?? "").trim();
  const log = options.logger ?? ((msg) => console.error(`[daemon] ${msg}`));

  let bridgeRef: ExtensionBridge | null = null;

  const httpHandler = async (req: IncomingMessage, res: ServerResponse) => {
    const bridge = bridgeRef;
    if (!bridge) {
      sendJson(res, 503, { ok: false, error: "Bridge not initialized" });
      return;
    }

    const parsedUrl = new URL(req.url || "/", `http://${host}:${port}`);
    const pathname = parsedUrl.pathname;

    // 1. Health endpoint (read-only status)
    if (req.method === "GET" && pathname === "/health") {
      const bound = bridge.getAddress();
      sendJson(res, 200, {
        ok: true,
        mode: "daemon",
        version: SERVER_VERSION,
        pid: process.pid,
        host: bound.host,
        port: bound.port,
        authEnabled: bridge.isAuthEnabled(),
        extensionConnected: bridge.isConnected(),
        clientInfo: bridge.getClientInfo(),
      });
      return;
    }

    // Reject browser cross-origin calls to control/MCP endpoints
    const origin = req.headers.origin;
    if (origin && !origin.startsWith("chrome-extension://")) {
      sendJson(res, 403, { ok: false, error: "Forbidden origin" });
      return;
    }

    // 2. Local authenticated RPC endpoint for stdio proxies
    if (req.method === "POST" && pathname === "/rpc") {
      if (!bridge.verifyAuthToken(extractHeaderToken(req))) {
        sendJson(res, 401, { ok: false, error: "Unauthorized (invalid or missing x-bridge-token)" });
        return;
      }
      try {
        const body = (await readJsonBody(req)) as {
          command?: Omit<Extract<ServerCommandMessage, { id: string }>, "id">;
          timeoutMs?: number;
        };
        if (!body?.command?.type) {
          sendJson(res, 400, { ok: false, error: "Missing command.type" });
          return;
        }
        const data = await bridge.sendCommand(body.command, Number(body.timeoutMs) || 125_000);
        sendJson(res, 200, { ok: true, data });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      }
      return;
    }

    // 3. Graceful shutdown endpoint (used by native host Stop button)
    if (req.method === "POST" && pathname === "/shutdown") {
      if (!bridge.verifyAuthToken(extractHeaderToken(req))) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      sendJson(res, 200, { ok: true, stopping: true });
      setTimeout(() => {
        if (options.onShutdownRequested) {
          options.onShutdownRequested();
        } else {
          bridge.close().finally(() => process.exit(0));
        }
      }, 50);
      return;
    }

    // 4. Stateless Streamable HTTP MCP endpoint (/mcp)
    if (pathname === "/mcp") {
      if (!bridge.verifyAuthToken(extractHeaderToken(req))) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, {
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
          id: null,
        });
        return;
      }

      const bound = bridge.getAddress();
      const mcpServer = createMcpServerForBridge(bridge, { host: bound.host, port: bound.port });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", () => {
        transport.close().catch(() => {});
        mcpServer.close().catch(() => {});
      });

      try {
        const parsedBody = await readJsonBody(req);
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: (err as Error).message },
            id: null,
          });
        }
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  };

  const bridge = new ExtensionBridge({
    host,
    port,
    authToken,
    allowedOrigins: options.allowedOrigins,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    httpHandler,
    logger: log,
  });
  bridgeRef = bridge;

  return { bridge };
}

async function main(): Promise<void> {
  const { bridge } = createBridgeDaemon();
  const bound = await bridge.start();
  console.error(`[daemon] Gemini MCP Bridge daemon ready on http://${bound.host}:${bound.port}`);

  const shutdown = async () => {
    await bridge.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[daemon] Fatal startup error:", err);
    process.exit(1);
  });
}
