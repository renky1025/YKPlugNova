import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBridgeServer } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Gemini MCP Bridge", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("returns error when extension is not connected", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());

    const addr = await bridge.start();
    assert.ok(addr.port > 0);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });

    await server.connect(serverTransport);
    cleanups.push(async () => server.close());
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());

    const tools = await client.listTools();
    assert.ok(tools.tools.some((t) => t.name === "query_gemini"));
    assert.ok(tools.tools.some((t) => t.name === "query_chatgpt"));
    assert.ok(tools.tools.some((t) => t.name === "get_bridge_status"));

    const res = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "hello" },
    });

    assert.equal(res.isError, true);
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    assert.match(text, /not connected/i);
  });

  it("bridges query_gemini and get_bridge_status over WebSocket", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      heartbeatIntervalMs: 50,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await server.connect(serverTransport);
    cleanups.push(async () => server.close());
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());

    const ws = new WebSocket(`ws://${addr.host}:${addr.port}`);
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    let sawPing = false;

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "ping") {
        sawPing = true;
        ws.send(JSON.stringify({ type: "pong", ts: msg.ts }));
      } else if (msg.type === "get_status") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: {
              extensionConnected: true,
              geminiTabs: [{ id: 42, url: "https://gemini.google.com/app", active: true }],
              chatgptTabs: [{ id: 88, url: "https://chatgpt.com/", active: false }],
            },
          })
        );
      } else if (msg.type === "query_gemini" || msg.type === "query_chatgpt") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: {
              markdown: `**${msg.type}**: ${msg.payload.prompt}`,
              text: `${msg.type}: ${msg.payload.prompt}`,
              url: msg.type === "query_chatgpt" ? "https://chatgpt.com/" : "https://gemini.google.com/app",
              elapsedMs: 120,
            },
          })
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", client: "mock-extension", version: "1.0.0" }));
        resolve();
      });
      ws.once("error", reject);
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sawPing, true);

    const statusRes = await client.callTool({ name: "get_bridge_status", arguments: {} });
    assert.notEqual(statusRes.isError, true);
    const statusJson = JSON.parse((statusRes.content as Array<{ type: string; text: string }>)[0].text);
    assert.equal(statusJson.extensionConnected, true);
    assert.equal(statusJson.geminiTabs[0].id, 42);
    assert.equal(statusJson.chatgptTabs[0].id, 88);

    const mdRes = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "Summarize MCP", format: "markdown" },
    });
    assert.equal((mdRes.content as Array<{ type: string; text: string }>)[0].text, "**query_gemini**: Summarize MCP");

    const textRes = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "Summarize MCP", format: "text" },
    });
    assert.equal((textRes.content as Array<{ type: string; text: string }>)[0].text, "query_gemini: Summarize MCP");

    const chatgptRes = await client.callTool({
      name: "query_chatgpt",
      arguments: { prompt: "Hello ChatGPT", format: "markdown" },
    });
    assert.equal((chatgptRes.content as Array<{ type: string; text: string }>)[0].text, "**query_chatgpt**: Hello ChatGPT");
  });

  it("handles custom timeout when extension does not respond", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await server.connect(serverTransport);
    cleanups.push(async () => server.close());
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());

    const ws = new WebSocket(`ws://${addr.host}:${addr.port}`);
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const res = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "never replies", timeout_ms: 1000 },
    });
    assert.equal(res.isError, true);
    const text = (res.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(text, /timed out/i);
  });

  it("runs stdio MCP transport and WebSocket server in same process", async () => {
    const testPort = 18085;
    const serverEntry = path.resolve(__dirname, "../src/index.js");

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: {
        ...process.env,
        GEMINI_BRIDGE_HOST: "127.0.0.1",
        GEMINI_BRIDGE_PORT: String(testPort),
      },
    });
    const client = new Client({ name: "stdio-test-client", version: "1.0.0" });
    cleanups.push(async () => client.close());
    await client.connect(transport);

    const ws = new WebSocket(`ws://127.0.0.1:${testPort}`);
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "query_gemini") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: { markdown: "stdio-ok", text: "stdio-ok" },
          })
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const res = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "hello stdio" },
    });
    assert.notEqual(res.isError, true);
    assert.equal((res.content as Array<{ type: string; text: string }>)[0].text, "stdio-ok");
  });
});
