#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ExtensionBridge } from "./bridge.js";
import {
  BridgeStatusResult,
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  DEFAULT_QUERY_TIMEOUT_MS,
  DEFAULT_QUIET_MS,
  QuerySiteResult,
  SiteTarget,
} from "./protocol.js";

export interface CreateBridgeServerOptions {
  host?: string;
  port?: number;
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
 * Create an MCP server wired to the local WebSocket extension bridge.
 */
export function createBridgeServer(options: CreateBridgeServerOptions = {}) {
  const host = options.host ?? process.env.GEMINI_BRIDGE_HOST ?? DEFAULT_BRIDGE_HOST;
  const port = options.port ?? Number(process.env.GEMINI_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT);

  const bridge = new ExtensionBridge({
    host,
    port,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    logger: options.logger,
  });

  const server = new McpServer({
    name: "gemini-mcp-bridge",
    version: "1.0.0",
  });

  for (const cfg of SITE_TOOLS) {
    server.registerTool(
      cfg.toolName,
      {
        title: cfg.title,
        description: cfg.description,
        inputSchema: {
          prompt: z.string().min(1).describe(cfg.promptDesc),
          new_chat: z.boolean().optional().describe(cfg.newChatDesc),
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
      async ({ prompt, new_chat, timeout_ms, quiet_ms, format }) => {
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
                newChat: new_chat ?? false,
                timeoutMs,
                quietMs,
                format: outputFormat,
              },
            },
            timeoutMs + 5_000
          );

          const content = outputFormat === "text" ? result.text : result.markdown || result.text;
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

  return { server, bridge };
}

async function main(): Promise<void> {
  const { server, bridge } = createBridgeServer();
  await bridge.start();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[mcp] Gemini MCP Bridge stdio transport connected");

  const shutdown = async () => {
    await server.close().catch(() => {});
    await bridge.close().catch(() => {});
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
