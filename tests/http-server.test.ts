import { expectLog } from "./helpers/expected-logs.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { request, type Server } from "node:http";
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
    try {
      await closeRuntime?.();
    } finally {
      vi.useRealTimers();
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
      body: new Uint8Array(gzipSync(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }))),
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
    const { content } = CallToolResultSchema.parse(result);
    expect(content[0].type).toBe("text");
    if (content[0].type === "text") {
      expect(content[0].text).toContain("**Mana Base Suggestion**");
      expect(content[0].text).toContain("• Colors: WU");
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

  it.each(["forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"])(
    "refuses unauthenticated proxy traffic with %s on both routes, even without Origin", async header => {
      const headers = { [header]: "proxy.example.org" };
      expect((await fetch(new URL("/health", baseUrl), { headers })).status).toBe(403);
      const mcp = await fetch(baseUrl, { method: "POST", headers, body: "{}" });
      expect(mcp.status).toBe(403);
      expect(mcp.headers.get("mcp-session-id")).toBeNull();
    }
  );

  it("requires an authenticated gateway for public Host values on a loopback listener", async () => {
    const status = await new Promise((resolve, reject) => {
      request(new URL("/health", baseUrl), { headers: { host: "public.example.org" } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end();
    });
    expect(status).toBe(403);
    expect((await fetch(new URL("/health", baseUrl))).status).toBe(200);
    expect(() => resolveHttpServerConfig({ HTTP_TRUST_PROXY_TLS: "true" })).toThrow("HTTP_AUTH_TOKEN");
  });

  it("requires bearer authentication for explicitly configured HTTP authentication", async () => {
    await closeRuntime?.();

    const runtime = createHttpAppServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "test-token",
      trustProxyTls: true,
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
    expect((await fetch(new URL("/health", baseUrl), { headers: { forwarded: "proto=https" } })).status).toBe(401);

    const authorized = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer test-token",
        "x-forwarded-proto": "https",
      },
      body,
    });
    expect(authorized.status).toBe(200);
    await authorized.text();

    const authorizedHealth = await fetch(new URL("/health", baseUrl), {
      headers: { authorization: "Bearer test-token", forwarded: "proto=https" },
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

  async function listenWithIdleCleanup() {
    await closeRuntime?.();
    // Keep real socket I/O and client timeouts. Only age sessions once the
    // handshake or the in-flight operation has reached the intended state.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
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
    return runtime.appServer;
  }

  it("expires idle HTTP MCP sessions", async () => {
    await listenWithIdleCleanup();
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

    vi.advanceTimersByTime(100);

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
    const appServer = await listenWithIdleCleanup();
    const tools = (appServer as unknown as {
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

      vi.advanceTimersByTime(100);
      await expect(client.ping()).resolves.toEqual({});
      finish();
      await expect(toolRequest).resolves.toMatchObject({ content: [{ type: "text", text: "finished" }] });

      vi.advanceTimersByTime(100);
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
    const appServer = await listenWithIdleCleanup();
    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const pendingResult = new Promise<void>((resolve) => { finish = resolve; });
    // Gate the upstream so both the initial read and follow-up page use the
    // real resource implementation without contacting Scryfall.
    Object.assign((appServer as unknown as { scryfallClient: object }).scryfallClient, {
      getBulkDataInfo: async () => [{ type: "oracle_cards", updated_at: "2026-04-19T00:00:00Z", jsonl_download_uri: "https://data.scryfall.io/test.jsonl.gz" }],
      streamBulkData: async function* () {
        begin();
        await pendingResult;
        for (let i = 0; i < 251; i++) yield { object: "card", id: String(i), name: "Test " + i };
      },
    });

    const client = new Client({ name: "active-resource-idle-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(baseUrl);
    try {
      await client.connect(transport);
      const read = client.readResource({ uri: "card-database://bulk" });
      void read.catch(() => undefined);
      await started;

      vi.advanceTimersByTime(100);
      await expect(client.ping()).resolves.toEqual({});
      finish();
      const firstPage = (await read).contents[0];
      if (!("text" in firstPage)) throw new Error("Expected a text snapshot");
      const first = JSON.parse(firstPage.text);
      expect(first.total_cards).toBe(251);
      const last = await client.readResource({ uri: first.next_page });
      const lastPage = last.contents[0];
      if (!("text" in lastPage)) throw new Error("Expected a text snapshot page");
      expect(JSON.parse(lastPage.text)).toMatchObject({ has_more: false, data: [{ id: "250" }] });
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
