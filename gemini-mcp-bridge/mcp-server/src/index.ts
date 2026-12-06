#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BridgeCommandClient, ExtensionBridge, SERVER_VERSION } from "./bridge.js";
import { DaemonBridgeProxy, probeRunningDaemon } from "./proxy.js";
import {
  BridgeStatusResult,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_QUIET_MS,
  ListConversationsResult,
  QuerySiteResult,
  ReadConversationResult,
  SiteTarget,
} from "./protocol.js";

export interface CreateBridgeServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  allowedOrigins?: string[];
  heartbeatIntervalMs?: number;
  logger?: (message: string) => void;
}

interface SiteToolConfig {
  toolName: "query_gemini" | "query_chatgpt";
  site: SiteTarget;
  title: string;
  description: string;
  newChatDesc: string;
  promptDesc: string;
}

const SITE_TOOLS: SiteToolConfig[] = [
  {
    toolName: "query_gemini",
    site: "gemini",
    title: "Query Gemini Web UI",
    description:
      "Send a prompt to https://gemini.google.com via the connected Chrome extension and return the generated response once complete.",
    promptDesc: "Prompt text to enter into Gemini.",
    newChatDesc: "Start a fresh Gemini conversation before sending the prompt.",
  },
  {
    toolName: "query_chatgpt",
    site: "chatgpt",
    title: "Query ChatGPT Web UI",
    description:
      "Send a prompt to https://chatgpt.com via the connected Chrome extension and return the generated response once complete.",
    promptDesc: "Prompt text to enter into ChatGPT.",
    newChatDesc: "Start a fresh ChatGPT conversation before sending the prompt.",
  },
];

/**
 * Register all Gemini/ChatGPT bridge tools onto an McpServer backed by either
 * a direct ExtensionBridge or a DaemonBridgeProxy.
 */
export function createMcpServerForBridge(
  bridge: BridgeCommandClient,
  endpoint: { host: string; port: number }
): McpServer {
  const { host, port } = endpoint;

  const server = new McpServer({
    name: "gemini-mcp-bridge",
    version: SERVER_VERSION,
  });

  for (const cfg of SITE_TOOLS) {
    server.registerTool(
      cfg.toolName,
      {
        title: cfg.title,
        description: cfg.description,
        inputSchema: {
          prompt: z.string().min(1).describe(cfg.promptDesc),
          conversation_id: z
            .string()
            .min(1)
            .optional()
            .describe("Exact conversation ID (cid) to target or open directly."),
          tab_id: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Exact Chrome tab ID to target."),
          new_chat: z.boolean().optional().describe(cfg.newChatDesc),
          model: z
            .string()
            .min(1)
            .optional()
            .describe("Target model or mode label to select and verify before sending (e.g. Pro, Thinking, Flash, o3)."),
          thinking: z
            .string()
            .min(1)
            .optional()
            .describe("Target thinking level or reasoning effort to select and verify (e.g. low, medium, high, max)."),
          focus_tab: z
            .boolean()
            .optional()
            .describe("Whether to bring the target tab to the foreground (default: false)."),
          confirm_before_send: z
            .boolean()
            .optional()
            .describe("Fill prompt and select model, then wait for user click on a floating confirmation button before sending (default: false)."),
          include_thoughts: z
            .boolean()
            .optional()
            .describe("Include extracted thinking/reasoning content when available (default: false)."),
          return_metadata: z
            .boolean()
            .optional()
            .describe("Return structured JSON including conversationId, tabId, model, thinking, thoughts, and response text (default: false)."),
          timeout_ms: z
            .number()
            .int()
            .min(1000)
            .max(600000)
            .optional()
            .describe("Maximum time in milliseconds to wait for generation to finish (default: 120000)."),
          quiet_ms: z
            .number()
            .int()
            .min(300)
            .max(30000)
            .optional()
            .describe("Required unchanged text duration in ms after Stop button disappears (default: 1500)."),
          format: z
            .enum(["markdown", "text"])
            .optional()
            .describe("Output format: markdown (default) or plain text."),
        },
      },
      async ({
        prompt,
        conversation_id,
        tab_id,
        new_chat,
        model,
        thinking,
        focus_tab,
        confirm_before_send,
        include_thoughts,
        return_metadata,
        timeout_ms,
        quiet_ms,
        format,
      }) => {
        const timeoutMs = timeout_ms ?? DEFAULT_QUERY_TIMEOUT_MS;
        const quietMs = quiet_ms ?? DEFAULT_QUIET_MS;
        const outputFormat = format ?? "markdown";

        try {
          const result = await bridge.sendCommand<QuerySiteResult>(
            {
              type: cfg.toolName,
              payload: {
                site: cfg.site,
                prompt,
                conversationId: conversation_id,
                tabId: tab_id,
                newChat: new_chat ?? false,
                model,
                thinking,
                focusTab: focus_tab ?? false,
                confirmBeforeSend: confirm_before_send ?? false,
                includeThoughts: include_thoughts ?? false,
                timeoutMs,
                quietMs,
                format: outputFormat,
              },
            },
            timeoutMs + 5_000
          );

          if (return_metadata) {
            return {
              content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
            };
          }

          const body = outputFormat === "text" ? result.text : result.markdown || result.text;
          const content =
            include_thoughts && result.thoughts
              ? `<thoughts>\n${result.thoughts}\n</thoughts>\n\n${body}`
              : body;

          return {
            content: [{ type: "text" as const, text: content }],
          };
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `${cfg.toolName} failed: ${(err as Error).message}`,
              },
            ],
          };
        }
      }
    );
  }

  server.registerTool(
    "read_conversation",
    {
      title: "Read Full Conversation History",
      description:
        "Read all turns (user prompts, assistant replies, and optional thinking/reasoning blocks) from a Gemini or ChatGPT conversation tab.",
      inputSchema: {
        site: z.enum(["gemini", "chatgpt"]).describe("Target site: gemini or chatgpt."),
        conversation_id: z
          .string()
          .min(1)
          .optional()
          .describe("Exact conversation ID (cid) to locate or open."),
        tab_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Exact Chrome tab ID to read."),
        include_thoughts: z
          .boolean()
          .optional()
          .describe("Extract thinking/reasoning blocks alongside assistant turns (default: true)."),
        focus_tab: z
          .boolean()
          .optional()
          .describe("Whether to focus the tab before reading (default: false)."),
        format: z
          .enum(["markdown", "text"])
          .optional()
          .describe("Preferred turn content format (default: markdown)."),
      },
    },
    async ({ site, conversation_id, tab_id, include_thoughts, focus_tab, format }) => {
      try {
        const result = await bridge.sendCommand<ReadConversationResult>(
          {
            type: "read_conversation",
            payload: {
              site,
              conversationId: conversation_id,
              tabId: tab_id,
              includeThoughts: include_thoughts ?? true,
              focusTab: focus_tab ?? false,
              format: format ?? "markdown",
            },
          },
          35_000
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `read_conversation failed: ${(err as Error).message}`,
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "list_conversations",
    {
      title: "List Open Conversations",
      description:
        "List open Gemini and ChatGPT tabs with their tab IDs, titles, URLs, and parsed conversation IDs (cid).",
      inputSchema: {
        site: z
          .enum(["gemini", "chatgpt", "all"])
          .optional()
          .describe("Filter by site: gemini, chatgpt, or all (default: all)."),
      },
    },
    async ({ site }) => {
      try {
        const result = await bridge.sendCommand<ListConversationsResult>(
          {
            type: "list_conversations",
            payload: { site: site ?? "all" },
          },
          10_000
        );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `list_conversations failed: ${(err as Error).message}`,
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "get_bridge_status",
    {
      title: "Get Browser Bridge Status",
      description:
        "Check whether the Chrome extension is connected over WebSocket and list open Gemini and ChatGPT tabs.",
      inputSchema: {},
    },
    async () => {
      const clientInfo = bridge.getClientInfo();
      if (!clientInfo.connected) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  wsAddress: `ws://${host}:${port}`,
                  authEnabled: bridge.isAuthEnabled(),
                  extensionConnected: false,
                  geminiTabs: [],
                  chatgptTabs: [],
                },
                null,
                2
              ),
            },
          ],
        };
      }

      try {
        const status = await bridge.sendCommand<BridgeStatusResult>({ type: "get_status" }, 5_000);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  wsAddress: `ws://${host}:${port}`,
                  authEnabled: bridge.isAuthEnabled(),
                  ...clientInfo,
                  ...status,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `get_bridge_status failed: ${(err as Error).message}`,
            },
          ],
        };
      }
    }
  );

  return server;
}

/**
 * Create an MCP server wired to a local WebSocket extension bridge.
 */
export function createBridgeServer(options: CreateBridgeServerOptions = {}) {
  const host = options.host ?? process.env.GEMINI_BRIDGE_HOST ?? DEFAULT_BRIDGE_HOST;
  const port = options.port ?? Number(process.env.GEMINI_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  const authToken = options.authToken ?? process.env.GEMINI_BRIDGE_TOKEN ?? "";

  const bridge = new ExtensionBridge({
    host,
    port,
    authToken,
    allowedOrigins: options.allowedOrigins,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    logger: options.logger,
  });

  const server = createMcpServerForBridge(bridge, { host, port });
  return { server, bridge };
}

async function main(): Promise<void> {
  const host = process.env.GEMINI_BRIDGE_HOST ?? DEFAULT_BRIDGE_HOST;
  const port = Number(process.env.GEMINI_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);
  const authToken = process.env.GEMINI_BRIDGE_TOKEN ?? "";

  let activeBridge: BridgeCommandClient;
  let server: McpServer;

  // Prefer attaching to an already-running local daemon so multiple MCP clients share port 8085 cleanly
  const existingDaemon = await probeRunningDaemon(host, port);
  if (existingDaemon?.mode === "daemon") {
    const proxy = new DaemonBridgeProxy({ host, port, authToken });
    await proxy.refreshHealth();
    activeBridge = proxy;
    server = createMcpServerForBridge(proxy, { host, port });
    console.error(`[mcp] Attached to running Gemini MCP Bridge daemon at http://${host}:${port}`);
  } else {
    const created = createBridgeServer({ host, port, authToken });
    try {
      await created.bridge.start();
      activeBridge = created.bridge;
      server = created.server;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE") {
        // Another daemon just came up on this port; fall back to proxy mode
        const proxy = new DaemonBridgeProxy({ host, port, authToken });
        activeBridge = proxy;
        server = createMcpServerForBridge(proxy, { host, port });
        console.error(`[mcp] Port ${port} already active; proxying to http://${host}:${port}`);
      } else {
        throw err;
      }
    }
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp] Gemini MCP Bridge stdio transport connected");

  const shutdown = async () => {
    await server.close().catch(() => {});
    await activeBridge.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[mcp] Fatal startup error:", err);
    process.exit(1);
  });
}
