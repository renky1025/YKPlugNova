import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  ExtensionInboundMessage,
  ServerCommandMessage,
} from "./protocol.js";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ExtensionBridgeOptions {
  host?: string;
  port?: number;
  heartbeatIntervalMs?: number;
  logger?: (message: string) => void;
}

export interface ClientInfo {
  connected: boolean;
  client?: string;
  version?: string;
  connectedAt?: string;
}

/**
 * Local WebSocket server that bridges MCP tool calls to the Chrome extension.
 */
export class ExtensionBridge {
  private readonly host: string;
  private readonly port: number;
  private readonly heartbeatIntervalMs: number;
  private readonly log: (message: string) => void;

  private wss: WebSocketServer | null = null;
  private activeSocket: WebSocket | null = null;
  private clientInfo: ClientInfo = { connected: false };
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<string, PendingRequest>();

  constructor(options: ExtensionBridgeOptions = {}) {
    this.host = options.host ?? DEFAULT_BRIDGE_HOST;
    this.port = options.port ?? DEFAULT_BRIDGE_PORT;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 25_000;
    this.log = options.logger ?? ((msg) => console.error(`[bridge] ${msg}`));
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.wss) {
      const addr = this.wss.address();
      if (addr && typeof addr !== "string") {
        return { host: addr.address, port: addr.port };
      }
      return { host: this.host, port: this.port };
    }

    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: this.host, port: this.port });

      const onStartupError = (err: Error) => {
        reject(err);
      };

      wss.once("error", onStartupError);
      wss.once("listening", () => {
        wss.off("error", onStartupError);
        this.wss = wss;

        wss.on("connection", (ws) => this.handleConnection(ws));
        wss.on("error", (err) => this.log(`WebSocket server error: ${err.message}`));

        this.startHeartbeat();

        const addr = wss.address();
        const boundPort = addr && typeof addr !== "string" ? addr.port : this.port;
        const boundHost = addr && typeof addr !== "string" ? addr.address : this.host;
        this.log(`Listening on ws://${boundHost}:${boundPort}`);
        resolve({ host: boundHost, port: boundPort });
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
    this.clientInfo = { connected: false };

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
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

  private handleConnection(ws: WebSocket): void {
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
      connectedAt: new Date().toISOString(),
    };
    this.log("Chrome extension connected");

    ws.on("message", (raw) => this.handleMessage(ws, raw.toString()));

    ws.on("close", (code, reason) => {
      if (this.activeSocket === ws) {
        this.activeSocket = null;
        this.clientInfo = { connected: false };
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
      case "hello":
        this.clientInfo = {
          connected: true,
          client: msg.client,
          version: msg.version,
          connectedAt: this.clientInfo.connectedAt ?? new Date().toISOString(),
        };
        break;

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
