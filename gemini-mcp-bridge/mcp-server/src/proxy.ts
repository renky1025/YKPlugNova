import type { BridgeCommandClient, ClientInfo } from "./bridge.js";
import type { ServerCommandMessage } from "./protocol.js";

export interface DaemonBridgeProxyOptions {
  host: string;
  port: number;
  authToken?: string;
}

export interface DaemonHealthResponse {
  ok: boolean;
  mode?: string;
  version?: string;
  pid?: number;
  authEnabled?: boolean;
  extensionConnected?: boolean;
  clientInfo?: ClientInfo;
}

/**
 * Probes whether a Gemini MCP Bridge daemon is already listening on host:port.
 */
export async function probeRunningDaemon(
  host: string,
  port: number,
  timeoutMs = 1_200
): Promise<DaemonHealthResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}/health`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as DaemonHealthResponse;
    return data?.ok ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Thin HTTP RPC proxy that lets a stdio MCP server delegate commands to an
 * already-running local bridge daemon without port conflicts.
 */
export class DaemonBridgeProxy implements BridgeCommandClient {
  private readonly baseUrl: string;
  private readonly authToken: string;
  private lastClientInfo: ClientInfo = { connected: false, authenticated: false };

  constructor(options: DaemonBridgeProxyOptions) {
    this.baseUrl = `http://${options.host}:${options.port}`;
    this.authToken = (options.authToken ?? "").trim();
  }

  isConnected(): boolean {
    return true;
  }

  isAuthEnabled(): boolean {
    return this.authToken.length > 0;
  }

  getClientInfo(): ClientInfo {
    return { ...this.lastClientInfo, connected: true };
  }

  async refreshHealth(): Promise<DaemonHealthResponse | null> {
    const url = new URL(this.baseUrl);
    const health = await probeRunningDaemon(url.hostname, Number(url.port));
    if (health?.clientInfo) {
      this.lastClientInfo = health.clientInfo;
    }
    return health;
  }

  async sendCommand<TResponse>(
    command: Omit<Extract<ServerCommandMessage, { id: string }>, "id">,
    timeoutMs: number
  ): Promise<TResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs + 2_000);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (this.authToken) {
        headers["x-bridge-token"] = this.authToken;
      }

      const res = await fetch(`${this.baseUrl}/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command, timeoutMs }),
        signal: controller.signal,
      });

      const body = (await res.json().catch(() => null)) as
        | { ok: boolean; data?: TResponse; error?: string }
        | null;

      if (!res.ok || !body?.ok) {
        throw new Error(body?.error || `Daemon RPC failed with HTTP ${res.status}`);
      }
      return body.data as TResponse;
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw new Error(`Timed out after ${timeoutMs}ms waiting for local bridge daemon response.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    // Proxy does not own the daemon lifecycle
  }
}
