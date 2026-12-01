import { parseSseMessage } from "./http-mcp-smoke-lib.mjs";
import { pathToFileURL } from "node:url";

export async function runSmoke({
  endpoint = process.env.MCP_HTTP_URL || "http://127.0.0.1:3000/mcp",
  fetchImpl = fetch,
} = {}) {
  const healthUrl = endpoint.replace(/\/mcp$/, "/health");

  let sessionId;
  let requestId = 1;

  async function postJsonRpc(payload) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    if (sessionId) {
      headers["mcp-session-id"] = sessionId;
    }

    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    const returnedSessionId = response.headers.get("mcp-session-id");
    if (returnedSessionId) {
      sessionId = returnedSessionId;
    }

    if (response.status === 202) {
      return null;
    }

    const text = await response.text();
    const parsed = response.headers.get("content-type")?.includes("text/event-stream")
      ? parseSseMessage(text)
      : JSON.parse(text);

    if (!response.ok || parsed?.error) {
      throw new Error(`MCP request failed: ${response.status} ${JSON.stringify(parsed?.error)}`);
    }

    return parsed.result;
  }

  let checksPassed = false;
  try {
    const health = await fetchImpl(healthUrl).then((response) => response.json());
    if (health.status !== "healthy") {
      throw new Error(`Health check failed: ${JSON.stringify(health)}`);
    }

    const initialize = await postJsonRpc({
      jsonrpc: "2.0",
      id: requestId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "scryfall-mcp-smoke", version: "0.1.0" },
      },
    });

    await postJsonRpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    const tools = await postJsonRpc({
      jsonrpc: "2.0",
      id: requestId++,
      method: "tools/list",
      params: {},
    });

    const commanderValidation = await postJsonRpc({
      jsonrpc: "2.0",
      id: requestId++,
      method: "tools/call",
      params: {
        name: "validate_brawl_commander",
        arguments: {
          card_identifier: "sos/223",
          format: "brawl",
        },
      },
    });

    if (commanderValidation?.isError) {
      throw new Error(`validate_brawl_commander failed: ${JSON.stringify(commanderValidation)}`);
    }

    const arenaSearch = await postJsonRpc({
      jsonrpc: "2.0",
      id: requestId++,
      method: "tools/call",
      params: {
        name: "search_cards",
        arguments: {
          query: "Opt",
          limit: 1,
          arena_only: true,
        },
      },
    });

    if (arenaSearch?.isError) {
      throw new Error(`search_cards failed: ${JSON.stringify(arenaSearch)}`);
    }

    const summary = {
      endpoint,
      health: health.status,
      server: initialize.serverInfo,
      toolCount: tools.tools.length,
      tools: tools.tools.map((tool) => tool.name),
      exercisedTools: ["validate_brawl_commander", "search_cards"],
    };
    checksPassed = true;
    return summary;
  } finally {
    if (sessionId) {
      try {
        const response = await fetchImpl(endpoint, {
          method: "DELETE",
          headers: { "mcp-session-id": sessionId },
        });
        if (!response.ok) {
          throw new Error(`MCP session cleanup failed: ${response.status}`);
        }
      } catch (cleanupError) {
        // A cleanup failure should not hide the check that originally failed.
        if (checksPassed) {
          throw cleanupError;
        }
      }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await runSmoke(), null, 2));
}
