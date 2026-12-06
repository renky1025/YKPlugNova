export const DEFAULT_BRIDGE_HOST = "127.0.0.1";
export const DEFAULT_BRIDGE_PORT = 8085;
export const DEFAULT_QUERY_TIMEOUT_MS = 120_000;
export const DEFAULT_QUIET_MS = 1_500;

export type ResponseFormat = "markdown" | "text";
export type SiteTarget = "gemini" | "chatgpt";

export interface QuerySitePayload {
  site?: SiteTarget;
  prompt: string;
  conversationId?: string;
  tabId?: number;
  newChat?: boolean;
  model?: string;
  thinking?: string;
  focusTab?: boolean;
  confirmBeforeSend?: boolean;
  includeThoughts?: boolean;
  timeoutMs?: number;
  quietMs?: number;
  format?: ResponseFormat;
}

export interface QuerySiteResult {
  markdown: string;
  text: string;
  thoughts?: string;
  url?: string;
  conversationId?: string | null;
  tabId?: number;
  model?: string | null;
  thinking?: string | null;
  elapsedMs?: number;
  site?: SiteTarget;
}

export interface ReadConversationPayload {
  site: SiteTarget;
  conversationId?: string;
  tabId?: number;
  includeThoughts?: boolean;
  focusTab?: boolean;
  format?: ResponseFormat;
}

export interface ConversationTurn {
  index: number;
  role: "user" | "assistant";
  markdown: string;
  text: string;
  thoughts?: string;
}

export interface ReadConversationResult {
  site: SiteTarget;
  tabId?: number;
  conversationId?: string | null;
  url?: string;
  title?: string;
  model?: string | null;
  thinking?: string | null;
  turns: ConversationTurn[];
}

export interface ListConversationsPayload {
  site?: SiteTarget | "all";
}

export interface TabSummary {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  conversationId?: string | null;
  site?: SiteTarget;
}

export interface ListConversationsResult {
  geminiTabs: TabSummary[];
  chatgptTabs: TabSummary[];
}

export interface BridgeStatusResult {
  extensionConnected: boolean;
  authEnabled?: boolean;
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
      type: "read_conversation";
      payload: ReadConversationPayload;
    }
  | {
      id: string;
      type: "list_conversations";
      payload: ListConversationsPayload;
    }
  | {
      id: string;
      type: "get_status";
      payload?: Record<string, never>;
    }
  | {
      type: "hello_ack";
      server: string;
      version: string;
      authenticated: boolean;
      serverProof?: string;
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
      token?: string;
      nonce?: string;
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
