export const DEFAULT_BRIDGE_HOST = "127.0.0.1";
export const DEFAULT_BRIDGE_PORT = 8085;
export const DEFAULT_QUERY_TIMEOUT_MS = 120_000;
export const DEFAULT_QUIET_MS = 1_500;

export type ResponseFormat = "markdown" | "text";
export type SiteTarget = "gemini" | "chatgpt";

export interface QuerySitePayload {
  site?: SiteTarget;
  prompt: string;
  newChat?: boolean;
  timeoutMs?: number;
  quietMs?: number;
  format?: ResponseFormat;
}

export interface QuerySiteResult {
  markdown: string;
  text: string;
  url?: string;
  elapsedMs?: number;
  site?: SiteTarget;
}

export interface TabSummary {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
}

export interface BridgeStatusResult {
  extensionConnected: boolean;
  geminiTabs: TabSummary[];
  chatgptTabs?: TabSummary[];
}

export type ServerCommandMessage =
  | {
      id: string;
      type: "query_gemini" | "query_chatgpt";
      payload: QuerySitePayload;
    }
  | {
      id: string;
      type: "get_status";
      payload?: Record<string, never>;
    }
  | {
      type: "ping" | "pong";
      ts: number;
    };

export type ExtensionInboundMessage =
  | {
      type: "hello";
      client?: string;
      version?: string;
    }
  | {
      type: "ping" | "pong";
      ts?: number;
    }
  | {
      type: "result";
      id: string;
      ok: boolean;
      data?: unknown;
      error?: string;
    };
