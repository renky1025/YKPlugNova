import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createBridgeServer } from "../src/index.js";
import { createBridgeDaemon } from "../src/daemon.js";
import { DaemonBridgeProxy, probeRunningDaemon } from "../src/proxy.js";
import { spawn } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Gemini MCP Bridge", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => {});
    }
  });

  it("returns error when extension is not connected and exposes all v1.2 tools", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());

    const addr = await bridge.start();
    assert.ok(addr.port > 0);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.2.0" });

    await server.connect(serverTransport);
    cleanups.push(async () => server.close());
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    assert.ok(names.includes("query_gemini"));
    assert.ok(names.includes("query_chatgpt"));
    assert.ok(names.includes("read_conversation"));
    assert.ok(names.includes("list_conversations"));
    assert.ok(names.includes("get_bridge_status"));

    const res = await client.callTool({
      name: "query_gemini",
      arguments: { prompt: "hello" },
    });

    assert.equal(res.isError, true);
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    assert.match(text, /not connected/i);
  });

  it("enforces origin policy and shared token mutual auth without displacing valid client", async () => {
    const token = "super-secret-bridge-token";
    const { server, bridge } = createBridgeServer({
      port: 0,
      authToken: token,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "auth-test-client", version: "1.2.0" });
    await server.connect(serverTransport);
    cleanups.push(async () => server.close());
    await client.connect(clientTransport);
    cleanups.push(async () => client.close());

    // 1. Disallowed browser origin must be rejected with 4003
    const badOriginCode = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(`ws://${addr.host}:${addr.port}?token=${token}`, {
        headers: { Origin: "https://evil.example.com" },
      });
      badWs.once("close", (code) => resolve(code));
    });
    assert.equal(badOriginCode, 4003);

    // 2. Missing/invalid token must be rejected with 4001
    const badTokenCode = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(`ws://${addr.host}:${addr.port}?token=wrong`, {
        headers: { Origin: "chrome-extension://abcdefghijklmnop" },
      });
      badWs.once("close", (code) => resolve(code));
    });
    assert.equal(badTokenCode, 4001);

    // 3. Valid token + extension origin succeeds and returns mutual hello_ack serverProof
    const nonce = "test-nonce-12345";
    const ws = new WebSocket(`ws://${addr.host}:${addr.port}?token=${token}`, {
      headers: { Origin: "chrome-extension://abcdefghijklmnop" },
    });
    cleanups.push(async () => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    });

    const helloAckPromise = new Promise<Record<string, unknown>>((resolve) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "hello_ack") resolve(msg);
      });
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", client: "mock-extension", version: "1.2.0", nonce }));
        resolve();
      });
      ws.once("error", reject);
    });

    const ack = await helloAckPromise;
    const expectedProof = createHash("sha256").update(`${token}:${nonce}`, "utf8").digest("hex");
    assert.equal(ack.authenticated, true);
    assert.equal(ack.serverProof, expectedProof);

    // 4. Subsequent unauthorized connection must NOT displace the active authenticated socket
    const hijackCode = await new Promise<number>((resolve) => {
      const rogue = new WebSocket(`ws://${addr.host}:${addr.port}`);
      rogue.once("close", (code) => resolve(code));
    });
    assert.equal(hijackCode, 4001);
    assert.equal(bridge.isConnected(), true);
  });

  it("bridges query options, metadata, thoughts, read_conversation, and list_conversations", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      heartbeatIntervalMs: 50,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.2.0" });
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
    const captured: { queryPayload: Record<string, unknown> | null } = { queryPayload: null };

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "ping") {
        sawPing = true;
        ws.send(JSON.stringify({ type: "pong", ts: msg.ts }));
      } else if (msg.type === "get_status" || msg.type === "list_conversations") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: {
              extensionConnected: true,
              geminiTabs: [
                {
                  id: 42,
                  url: "https://gemini.google.com/app/abc123",
                  conversationId: "abc123",
                  active: true,
                },
              ],
              chatgptTabs: [
                {
                  id: 88,
                  url: "https://chatgpt.com/c/xyz789",
                  conversationId: "xyz789",
                  active: false,
                },
              ],
            },
          })
        );
      } else if (msg.type === "read_conversation") {
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: {
              site: msg.payload.site,
              tabId: 42,
              conversationId: msg.payload.conversationId || "abc123",
              url: "https://gemini.google.com/app/abc123",
              model: "Pro",
              thinking: "high",
              turns: [
                { index: 0, role: "user", markdown: "Hi", text: "Hi" },
                {
                  index: 1,
                  role: "assistant",
                  markdown: "Hello!",
                  text: "Hello!",
                  thoughts: "Greeting the user",
                },
              ],
            },
          })
        );
      } else if (msg.type === "query_gemini" || msg.type === "query_chatgpt") {
        captured.queryPayload = msg.payload;
        ws.send(
          JSON.stringify({
            id: msg.id,
            type: "result",
            ok: true,
            data: {
              site: msg.payload.site,
              markdown: `**${msg.type}**: ${msg.payload.prompt}`,
              text: `${msg.type}: ${msg.payload.prompt}`,
              thoughts: "Step 1: analyze",
              conversationId: msg.payload.conversationId || "abc123",
              tabId: msg.payload.tabId || 42,
              model: msg.payload.model || "Pro",
              thinking: msg.payload.thinking || "high",
              url:
                msg.type === "query_chatgpt"
                  ? "https://chatgpt.com/c/xyz789"
                  : "https://gemini.google.com/app/abc123",
              elapsedMs: 120,
            },
          })
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", client: "mock-extension", version: "1.2.0" }));
        resolve();
      });
      ws.once("error", reject);
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(sawPing, true);

    const listRes = await client.callTool({ name: "list_conversations", arguments: { site: "all" } });
    assert.notEqual(listRes.isError, true);
    const listJson = JSON.parse((listRes.content as Array<{ type: string; text: string }>)[0].text);
    assert.equal(listJson.geminiTabs[0].conversationId, "abc123");
    assert.equal(listJson.chatgptTabs[0].conversationId, "xyz789");

    const readRes = await client.callTool({
      name: "read_conversation",
      arguments: { site: "gemini", conversation_id: "abc123", include_thoughts: true },
    });
    assert.notEqual(readRes.isError, true);
    const readJson = JSON.parse((readRes.content as Array<{ type: string; text: string }>)[0].text);
    assert.equal(readJson.turns.length, 2);
    assert.equal(readJson.turns[1].thoughts, "Greeting the user");

    const metaRes = await client.callTool({
      name: "query_gemini",
      arguments: {
        prompt: "Summarize MCP",
        conversation_id: "abc123",
        model: "Pro",
        thinking: "high",
        focus_tab: false,
        confirm_before_send: true,
        include_thoughts: true,
        return_metadata: true,
      },
    });
    assert.notEqual(metaRes.isError, true);
    assert.equal(captured.queryPayload?.conversationId, "abc123");
    assert.equal(captured.queryPayload?.model, "Pro");
    assert.equal(captured.queryPayload?.thinking, "high");
    assert.equal(captured.queryPayload?.focusTab, false);
    assert.equal(captured.queryPayload?.confirmBeforeSend, true);

    const metaJson = JSON.parse((metaRes.content as Array<{ type: string; text: string }>)[0].text);
    assert.equal(metaJson.conversationId, "abc123");
    assert.equal(metaJson.thoughts, "Step 1: analyze");

    const thoughtsTextRes = await client.callTool({
      name: "query_chatgpt",
      arguments: { prompt: "Hello ChatGPT", include_thoughts: true },
    });
    const thoughtsOutput = (thoughtsTextRes.content as Array<{ type: string; text: string }>)[0].text;
    assert.match(thoughtsOutput, /<thoughts>\nStep 1: analyze\n<\/thoughts>/);
    assert.match(thoughtsOutput, /\*\*query_chatgpt\*\*: Hello ChatGPT/);
  });

  it("handles custom timeout when extension does not respond", async () => {
    const { server, bridge } = createBridgeServer({
      port: 0,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "1.2.0" });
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
    const client = new Client({ name: "stdio-test-client", version: "1.2.0" });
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

  it("supports persistent daemon mode with HTTP /health, /rpc proxy, and Streamable HTTP /mcp", async () => {
    const token = "daemon-secret-token";
    const { bridge } = createBridgeDaemon({
      port: 0,
      authToken: token,
      logger: () => {},
    });
    cleanups.push(async () => bridge.close());
    const addr = await bridge.start();

    const health = await probeRunningDaemon(addr.host, addr.port);
    assert.equal(health?.ok, true);
    assert.equal(health?.mode, "daemon");
    assert.equal(health?.authEnabled, true);

    // Connect mock Chrome extension
    const ws = new WebSocket(`ws://${addr.host}:${addr.port}?token=${token}`);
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
            data: { markdown: `daemon:${msg.payload.prompt}`, text: `daemon:${msg.payload.prompt}` },
          })
        );
      }
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", client: "mock-extension", version: "1.3.0" }));
        resolve();
      });
      ws.once("error", reject);
    });

    // Unauthorized RPC must fail with 401
    const unauthProxy = new DaemonBridgeProxy({ host: addr.host, port: addr.port, authToken: "wrong" });
    await assert.rejects(
      () => unauthProxy.sendCommand({ type: "query_gemini", payload: { prompt: "hi" } }, 3_000),
      /unauthorized/i
    );

    // Authorized proxy succeeds
    const proxy = new DaemonBridgeProxy({ host: addr.host, port: addr.port, authToken: token });
    const rpcRes = await proxy.sendCommand<{ markdown: string }>(
      { type: "query_gemini", payload: { prompt: "via-proxy" } },
      3_000
    );
    assert.equal(rpcRes.markdown, "daemon:via-proxy");

    // Streamable HTTP /mcp initialize request succeeds with token
    const mcpRes = await fetch(`http://${addr.host}:${addr.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-bridge-token": token,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    assert.match(mcpText, /gemini-mcp-bridge/);
  });

  it("responds to Chrome Native Messaging length-prefixed status frames in host.mjs", async () => {
    const hostScript = path.resolve(__dirname, "../../../native-host/host.mjs");
    const child = spawn(process.execPath, [hostScript], { stdio: ["pipe", "pipe", "pipe"] });
    cleanups.push(async () => {
      child.kill();
    });

    const reqBuf = Buffer.from(JSON.stringify({ action: "status", port: 19999 }), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(reqBuf.length, 0);
    child.stdin.write(Buffer.concat([header, reqBuf]));
    child.stdin.end();

    const outChunks: Buffer[] = [];
    for await (const chunk of child.stdout) {
      outChunks.push(Buffer.from(chunk));
    }
    const full = Buffer.concat(outChunks);
    assert.ok(full.length >= 4);
    const len = full.readUInt32LE(0);
    const payload = JSON.parse(full.subarray(4, 4 + len).toString("utf8"));
    assert.equal(payload.ok, true);
    assert.equal(payload.hostVersion, "1.3.0");
    assert.equal(payload.running, false);
    assert.ok(payload.mcpConfig?.mcpServers?.["gemini-bridge"]);
  });
});
