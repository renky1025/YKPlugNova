import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  ExtensionInboundMessage,
  ServerCommandMessage,
} from "./protocol.js";

export const SERVER_VERSION = "1.3.0";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ExtensionBridgeOptions {
  host?: string;
  port?: number;
  authToken?: string;
  allowedOrigins?: string[];
  heartbeatIntervalMs?: number;
  httpHandler?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  logger?: (message: string) => void;
}

export interface ClientInfo {
  connected: boolean;
  authenticated: boolean;
  client?: string;
  version?: string;
  connectedAt?: string;
}

export interface BridgeCommandClient {
  isConnected(): boolean;
  isAuthEnabled(): boolean;
  getClientInfo(): ClientInfo;
  sendCommand<TResponse>(
    command: Omit<Extract<ServerCommandMessage, { id: string }>, "id">,
    timeoutMs: number
  ): Promise<TResponse>;
  close(): Promise<void>;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function tokensEqual(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Local HTTP + WebSocket server that bridges MCP tool calls to the Chrome extension.
 */
export class ExtensionBridge implements BridgeCommandClient {
  private readonly host: string;
  private readonly port: number;
  private readonly authToken: string;
  private readonly allowedOrigins: string[];
  private readonly heartbeatIntervalMs: number;
  private readonly httpHandler?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  private readonly log: (message: string) => void;

  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private clientInfo: ClientInfo = { connected: false, authenticated: false };
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<string, PendingRequest>();

  constructor(options: ExtensionBridgeOptions = {}) {
    this.host = options.host ?? DEFAULT_BRIDGE_HOST;
    this.port = options.port ?? DEFAULT_BRIDGE_PORT;
    this.authToken = (options.authToken ?? "").trim();
    this.allowedOrigins = options.allowedOrigins ?? [];
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.httpHandler = options.httpHandler;
    this.log = options.logger ?? ((msg) => console.error(`[bridge] ${msg}`));
  }

  isAuthEnabled(): boolean {
    return this.authToken.length > 0;
  }

  verifyAuthToken(supplied: string | undefined): boolean {
    if (!this.isAuthEnabled()) return true;
    if (!supplied) return false;
    return tokensEqual(supplied.trim(), this.authToken);
  }

  getAddress(): { host: string; port: number } {
    const addr = this.httpServer?.address();
    if (addr && typeof addr !== "string") {
      return { host: addr.address, port: addr.port };
    }
    return { host: this.host, port: this.port };
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.httpServer && this.wss) {
      return this.getAddress();
    }

    return new Promise((resolve, reject) => {
      const httpServer = createServer((req, res) => {
        if (this.httpHandler) {
          Promise.resolve(this.httpHandler(req, res)).catch((err) => {
            if (!res.headersSent) {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
            }
          });
          return;
        }
        if (req.method === "GET" && req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              mode: "stdio",
              version: SERVER_VERSION,
              pid: process.pid,
              authEnabled: this.isAuthEnabled(),
              extensionConnected: this.isConnected(),
              clientInfo: this.getClientInfo(),
            })
          );
          return;
        }
        res.writeHead(426, { "content-type": "text/plain" });
        res.end("Upgrade Required");
      });

      const wss = new WebSocketServer({ server: httpServer });

      const onStartupError = (err: Error) => {
        wss.close();
        reject(err);
      };

      httpServer.once("error", onStartupError);
      httpServer.listen(this.port, this.host, () => {
        httpServer.off("error", onStartupError);
        this.httpServer = httpServer;
        this.wss = wss;

        wss.on("connection", (ws, req) => this.handleConnection(ws, req));
        wss.on("error", (err) => this.log(`WebSocket server error: ${err.message}`));
        httpServer.on("error", (err) => this.log(`HTTP server error: ${err.message}`));

        this.startHeartbeat();

        const bound = this.getAddress();
        this.log(
          `Listening on ws://${bound.host}:${bound.port} (auth=${this.isAuthEnabled() ? "enabled" : "disabled"})`
        );
        resolve(bound);
      });
    });
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    this.rejectAllPending(new Error("WebSocket bridge server closed"));

    if (this.activeSocket) {
      try {
        this.activeSocket.close(1000, "Server shutting down");
      } catch {
        // Ignore close errors during shutdown
      }
      this.activeSocket = null;
    }
    this.clientInfo = { connected: false, authenticated: false };

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }

  isConnected(): boolean {
    return this.activeSocket !== null && this.activeSocket.readyState === WebSocket.OPEN;
  }

  getClientInfo(): ClientInfo {
    return { ...this.clientInfo, connected: this.isConnected() };
  }

  async sendCommand<TResponse>(
    command: Omit<Extract<ServerCommandMessage, { id: string }>, "id">,
    timeoutMs: number
  ): Promise<TResponse> {
    if (!this.activeSocket || this.activeSocket.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Chrome extension is not connected to ws://${this.host}:${this.port}. Open Chrome with the Gemini MCP Bridge extension loaded.`
      );
    }

    const id = randomUUID();
    const message: ServerCommandMessage = { ...command, id } as ServerCommandMessage;

    return new Promise<TResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Chrome extension response.`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => resolve(val as TResponse),
        reject,
        timer,
      });

      this.activeSocket!.send(JSON.stringify(message), (err) => {
        if (!err) return;
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error(`Failed to send command to extension: ${err.message}`));
        }
      });
    });
  }

  private isOriginAllowed(originHeader: string | undefined): boolean {
    if (!originHeader) {
      return true;
    }
    if (originHeader.startsWith("chrome-extension://")) {
      return true;
    }
    return this.allowedOrigins.includes(originHeader);
  }

  private extractRequestToken(req: IncomingMessage): string {
    const headerToken = req.headers["x-bridge-token"];
    if (typeof headerToken === "string" && headerToken.trim()) {
      return headerToken.trim();
    }
    if (req.url) {
      try {
        const parsed = new URL(req.url, `http://${this.host}:${this.port}`);
        const queryToken = parsed.searchParams.get("token");
        if (queryToken) return queryToken.trim();
      } catch {
        // Ignore malformed URL
      }
    }
    return "";
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (!this.isOriginAllowed(origin)) {
      this.log(`Rejected WebSocket connection from disallowed origin: ${origin}`);
      ws.close(4003, "Forbidden origin");
      return;
    }

    if (this.isAuthEnabled()) {
      const suppliedToken = this.extractRequestToken(req);
      if (!suppliedToken || !tokensEqual(suppliedToken, this.authToken)) {
        this.log("Rejected unauthorized WebSocket connection (missing or invalid token)");
        ws.close(4001, "Unauthorized");
        return;
      }
    }

    if (this.activeSocket && this.activeSocket !== ws) {
      this.log("Replacing previous extension connection");
      try {
        this.activeSocket.close(1000, "Replaced by new connection");
      } catch {
        // Ignore stale socket close errors
      }
      this.rejectAllPending(new Error("Extension connection was replaced before completing request"));
    }

    this.activeSocket = ws;
    this.clientInfo = {
      connected: true,
      authenticated: this.isAuthEnabled(),
      connectedAt: new Date().toISOString(),
    };
    this.log("Chrome extension connected");

    ws.on("message", (raw) => this.handleMessage(ws, raw.toString()));

    ws.on("close", (code, reason) => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.clientInfo = { connected: false, authenticated: false };
        this.rejectAllPending(
          new Error(`Extension disconnected (code=${code}, reason=${reason.toString() || "none"})`)
        );
        this.log(`Chrome extension disconnected (code=${code})`);
      }
    });

    ws.on("error", (err) => {
      this.log(`Extension socket error: ${err.message}`);
    });
  }

  private handleMessage(ws: WebSocket, raw: string): void {
    let msg: ExtensionInboundMessage;
    try {
      msg = JSON.parse(raw) as ExtensionInboundMessage;
    } catch {
      this.log("Received non-JSON message from extension");
      return;
    }

    switch (msg.type) {
      case "hello": {
        this.clientInfo = {
          connected: true,
          authenticated: this.isAuthEnabled(),
          client: msg.client,
          version: msg.version,
          connectedAt: this.clientInfo.connectedAt ?? new Date().toISOString(),
        };
        if (ws.readyState === WebSocket.OPEN) {
          const ack: ServerCommandMessage = {
            type: "hello_ack",
            server: "gemini-mcp-bridge",
            version: SERVER_VERSION,
            authenticated: this.isAuthEnabled(),
            serverProof:
              this.isAuthEnabled() && msg.nonce
                ? sha256Hex(`${this.authToken}:${msg.nonce}`)
                : undefined,
          };
          ws.send(JSON.stringify(ack));
        }
        break;
      }

      case "ping":
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "pong", ts: msg.ts ?? Date.now() }));
        }
        break;

      case "pong":
        break;

      case "result": {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(msg.error || "Unknown error from Chrome extension"));
        }
        break;
      }

      default:
        break;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      if (!this.activeSocket || this.activeSocket.readyState !== WebSocket.OPEN) {
        return;
      }
      try {
        this.activeSocket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch (err) {
        this.log(`Heartbeat send failed: ${(err as Error).message}`);
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
