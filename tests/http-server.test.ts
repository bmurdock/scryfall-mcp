import { expectLog } from "./helpers/expected-logs.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { createHttpAppServer, resolveHttpServerConfig, type HttpServerConfig } from "../src/http.js";

describe("HTTP transport entrypoint", () => {
  let server: Server;
  let baseUrl: URL;
  let closeRuntime: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
    });

    server = runtime.server;
    closeRuntime = runtime.close;

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address() as AddressInfo;
    const config = runtime.config as HttpServerConfig;
    baseUrl = new URL(`http://127.0.0.1:${address.port}${config.mcpPath}`);
  });

  afterEach(async () => {
    if (closeRuntime) {
      await closeRuntime();
    }
  });

  it("supports MCP initialization and tool discovery over Streamable HTTP", async () => {
    const client = new Client({
      name: "scryfall-http-test-client",
      version: "1.0.0",
    });
    const transport = new StreamableHTTPClientTransport(baseUrl);

    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("search_cards");
    expect(tools.tools.map((tool) => tool.name)).toContain("suggest_mana_base");

    await transport.close();
  });

  it("rejects an ordinary compressed JSON body without mounting decompression middleware", async () => {
    expectLog("warn", "Invalid JSON body for HTTP MCP request", { operation: "http_transport" });
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        Accept: "application/json, text/event-stream",
      },
      body: gzipSync(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "Bad Request: Invalid JSON body" },
    });

    const client = new Client({ name: "after-compressed-body", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(baseUrl);
    try {
      await client.connect(transport);
      await expect(client.ping()).resolves.toEqual({});
    } finally {
      await transport.close();
    }
  });

  it("executes a representative tool over Streamable HTTP", async () => {
    const client = new Client({
      name: "scryfall-http-test-client",
      version: "1.0.0",
    });
    const transport = new StreamableHTTPClientTransport(baseUrl);

    await client.connect(transport);

    const result = await client.callTool({
      name: "suggest_mana_base",
      arguments: {
        color_requirements: "WU",
        deck_size: 60,
        format: "modern",
        strategy: "control",
        budget: "moderate",
      },
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].type).toBe("text");
    if (result.content[0].type === "text") {
      expect(result.content[0].text).toContain("**Mana Base Suggestion**");
      expect(result.content[0].text).toContain("• Colors: WU");
    }

    await transport.close();
  });

  it("rejects non-loopback browser origins by default", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: "https://example.com",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: {
            name: "bad-origin-client",
            version: "1.0.0",
          },
        },
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: "Forbidden: Origin is not allowed for this MCP endpoint",
      },
    });
  });

  it("requires bearer authentication for explicitly configured HTTP authentication", async () => {
    await closeRuntime?.();

    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "test-token",
      maxSessions: 1,
    });
    server = runtime.server;
    closeRuntime = runtime.close;

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address() as AddressInfo;
    const config = runtime.config as HttpServerConfig;
    baseUrl = new URL(`http://127.0.0.1:${address.port}${config.mcpPath}`);
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "auth-test-client", version: "1.0.0" },
      },
    });

    const unauthorized = await fetch(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body,
    });
    expect(unauthorized.status).toBe(401);

    const unauthorizedHealth = await fetch(new URL("/health", baseUrl));
    expect(unauthorizedHealth.status).toBe(401);

    const authorized = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token",
      },
      body,
    });
    expect(authorized.status).toBe(200);
    await authorized.text();

    const authorizedHealth = await fetch(new URL("/health", baseUrl), {
      headers: { authorization: "Bearer test-token" },
    });
    expect(authorizedHealth.status).toBe(200);

    const overLimit = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token",
      },
      body,
    });
    expect(overLimit.status).toBe(503);
  });

  it("requires authentication and an explicit trusted TLS proxy for non-loopback bindings", () => {
    expect(() => resolveHttpServerConfig({ HTTP_HOST: "0.0.0.0" })).toThrow(
      "HTTP_AUTH_TOKEN is required when HTTP_HOST is not loopback"
    );

    expect(() => resolveHttpServerConfig({
      HTTP_HOST: "0.0.0.0",
      HTTP_AUTH_TOKEN: "test-token",
    })).toThrow("HTTP_TRUST_PROXY_TLS=true is required when HTTP_HOST is not loopback");

    const config = resolveHttpServerConfig({
      HTTP_HOST: "0.0.0.0",
      HTTP_AUTH_TOKEN: "test-token",
      HTTP_TRUST_PROXY_TLS: "true",
    });
    expect(config.authToken).toBe("test-token");
    expect(config.trustProxyTls).toBe(true);
  });

  it.each([[100, 202], [101, 400]])(
    "enforces the SDK batch boundary for %i notifications",
    async (size, expectedStatus) => {
      if (size > 100) expectLog("error", "HTTP transport error", { operation: "http_transport" });
      const client = new Client({ name: "batch-limit-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(baseUrl);
      try {
        await client.connect(transport);
        const response = await fetch(baseUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": transport.sessionId!,
          },
          body: JSON.stringify(Array.from({ length: size }, () => ({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }))),
        });
        expect(response.status).toBe(expectedStatus);
        if (expectedStatus === 400) {
          await expect(response.json()).resolves.toMatchObject({
            error: { code: -32600, message: "Invalid Request: Batch must not exceed 100 messages" },
          });
        } else {
          await response.text();
        }
      } finally {
        await transport.close();
      }
    }
  );

  it("rejects excessive JSON structure before SDK request validation", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ params: { arguments: { items: Array(10_000).fill(0) } } }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "Too many JSON array elements or object keys" },
    });
  });

  it("rejects oversized JSON request bodies", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "x".repeat(2_000_000),
    });

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: "Payload Too Large",
      },
    });
  });

  it("returns unavailable readiness while the Scryfall circuit breaker is open", async () => {
    expectLog("warn", "Rate limiter health check failed", { service: "rateLimiter" });
    await closeRuntime?.();

    const runtime = createHttpAppServer({ host: "127.0.0.1", port: 0 });
    server = runtime.server;
    closeRuntime = runtime.close;
    const rateLimiter = (
      runtime.appServer as unknown as { rateLimiter: { recordError: (status?: number) => void } }
    ).rateLimiter;
    rateLimiter.recordError(500);
    rateLimiter.recordError(500);
    rateLimiter.recordError(500);

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/health`);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      status: "degraded",
      services: { rateLimiter: "unhealthy" },
    });
  });

  it("expires idle HTTP MCP sessions", async () => {
    await closeRuntime?.();

    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
      sessionIdleMs: 50,
      sessionCleanupIntervalMs: 5,
    });
    server = runtime.server;
    closeRuntime = runtime.close;

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });

    const address = server.address() as AddressInfo;
    const config = runtime.config as HttpServerConfig;
    baseUrl = new URL(`http://127.0.0.1:${address.port}${config.mcpPath}`);

    const initialize = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: {
            name: "idle-session-test",
            version: "1.0.0",
          },
        },
      }),
    });
    const sessionId = initialize.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initialize.text();

    await new Promise((resolve) => setTimeout(resolve, 100));

    const afterIdle = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });

    expect(afterIdle.status).toBe(404);
    await expect(afterIdle.json()).resolves.toMatchObject({
      error: {
        message: "Not Found: Session not found",
      },
    });

    const replacementWithExpiredSession = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": sessionId!,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: {
            name: "expired-session-replacement-test",
            version: "1.0.0",
          },
        },
      }),
    });

    expect(replacementWithExpiredSession.status).toBe(404);
    await replacementWithExpiredSession.text();

    const replacement = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: {
            name: "replacement-session-test",
            version: "1.0.0",
          },
        },
      }),
    });

    expect(replacement.status).toBe(200);
    expect(replacement.headers.get("mcp-session-id")).toBeTruthy();
    await replacement.text();
  });

  it("keeps an active tool request alive through idle cleanup, then expires it after completion", async () => {
    await closeRuntime?.();

    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
      sessionIdleMs: 5,
      sessionCleanupIntervalMs: 5,
    });
    server = runtime.server;
    closeRuntime = runtime.close;
    const tools = (runtime.appServer as unknown as {
      tools: Map<string, { execute: (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }> }>;
    }).tools;
    const tool = tools.get("suggest_mana_base");
    expect(tool).toBeDefined();

    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const pendingResult = new Promise<void>((resolve) => { finish = resolve; });
    tool!.execute = async () => {
      begin();
      await pendingResult;
      return { content: [{ type: "text", text: "finished" }] };
    };

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const config = runtime.config as HttpServerConfig;
    baseUrl = new URL(`http://127.0.0.1:${address.port}${config.mcpPath}`);

    const client = new Client({ name: "active-tool-idle-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(baseUrl);
    try {
      await client.connect(transport);
      const toolRequest = client.callTool({
        name: "suggest_mana_base",
        arguments: { color_requirements: "WU" },
      });
      void toolRequest.catch(() => undefined);
      await started;

      await new Promise((resolve) => setTimeout(resolve, 100));
      finish();
      await expect(toolRequest).resolves.toMatchObject({ content: [{ type: "text", text: "finished" }] });

      await new Promise((resolve) => setTimeout(resolve, 100));
      const afterIdle = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": transport.sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });

      expect(afterIdle.status).toBe(404);
      await afterIdle.text();
    } finally {
      finish();
      await transport.close().catch(() => undefined);
    }
  });

  it("keeps an active bulk resource read alive through idle cleanup", async () => {
    await closeRuntime?.();

    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
      sessionIdleMs: 50,
      sessionCleanupIntervalMs: 5,
    });
    server = runtime.server;
    closeRuntime = runtime.close;
    const resources = (runtime.appServer as unknown as {
      resources: Map<string, { getData: () => Promise<string> }>;
    }).resources;
    const bulkResource = resources.get("card-database://bulk");
    expect(bulkResource).toBeDefined();

    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const pendingResult = new Promise<void>((resolve) => { finish = resolve; });
    bulkResource!.getData = async () => {
      begin();
      await pendingResult;
      return "finished";
    };

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const config = runtime.config as HttpServerConfig;
    baseUrl = new URL(`http://127.0.0.1:${address.port}${config.mcpPath}`);

    const client = new Client({ name: "active-resource-idle-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(baseUrl);
    try {
      await client.connect(transport);
      const read = client.readResource({ uri: "card-database://bulk" });
      void read.catch(() => undefined);
      await started;

      await new Promise((resolve) => setTimeout(resolve, 100));
      finish();
      await expect(read).resolves.toMatchObject({ contents: [{ text: "finished" }] });
    } finally {
      finish();
      await transport.close().catch(() => undefined);
    }
  });

  it("distinguishes missing and unknown session IDs for session methods", async () => {
    for (const method of ["GET", "DELETE"] as const) {
      const missing = await fetch(baseUrl, { method });
      expect(missing.status).toBe(400);
      await expect(missing.json()).resolves.toMatchObject({
        error: { message: "Bad Request: No valid session ID provided" },
      });

      const unknown = await fetch(baseUrl, {
        method,
        headers: { "mcp-session-id": "unknown-session-id" },
      });
      expect(unknown.status).toBe(404);
      await expect(unknown.json()).resolves.toMatchObject({
        error: { message: "Not Found: Session not found" },
      });
    }
  });
});
