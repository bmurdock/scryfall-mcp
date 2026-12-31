# Scryfall MCP Server

Search Magic: The Gathering cards, check rulings and prices, and plan decks from a Model Context Protocol (MCP) client. Card and set data come from Scryfall. Rules searches use the bundled [Comprehensive Rules](mtgrules.txt).

Use **stdio** (standard input and output) when your client can launch a local process. Choose **Streamable HTTP** when the client needs a URL. The HTTP listener defaults to loopback.

[Quick start](#quick-start) · [Client integration](#client-integration) · [Tools](#tool-reference) · [Resources and prompts](#resources-and-prompts) · [Deckbuilding](#deckbuilding) · [Configuration](#configuration) · [Operations](#operations) · [Troubleshooting](#troubleshooting) · [Contributing](#contributing-security-and-license)

## Quick start

You need npm and a Node.js version matching `^20.19.0 || ^22.13.0 || >=24.0.0`. Run these commands from a terminal.

```bash
git clone https://github.com/bmurdock/scryfall-mcp.git
cd scryfall-mcp
npm install
npm run build
```

The build compiles TypeScript and runs the tests. Keep `mtgrules.txt` at the repository root. The defaults work without a `.env` file. The test suite needs permission to open local sockets.

For a quick check using the installed dependencies, run `npm test -- tests/documentation.test.ts`. This connects an in-memory MCP client, validates the examples and runs the local rules lookup below. It requires no client configuration or Scryfall access.

1. [Connect your client](#client-integration). If you only want to check the compiled server, the [optional Inspector command](#mcp-inspector-and-local-development) runs the lookup in step 3 directly.
2. List the tools. Expect **15 tools**, including `query_rules`. The server also exposes **3 resources** and **2 prompts**.
3. Call `query_rules` with `query` set to `702.9a`. If you use MCP directly, send this object as the `params` of `tools/call`.

```json
{
  "name": "query_rules",
  "arguments": { "query": "702.9a", "context_lines": 1 }
}
```

Look for the flying rule and `structuredContent.effective_date`. This checks the local connection and rules file without a Scryfall request. To check live access, try [a card search](TOOLS.md#search_cards).

## Client integration

### Claude Desktop

Merge the `scryfall` entry from [the example configuration](claude-desktop-config.example.json) into your existing `mcpServers` object. Replace the placeholder with the absolute path to `dist/index.js`. Use an absolute path to `node` too if the app cannot find it. Restart Claude Desktop.

| System | Configuration file |
| --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |
| Linux | `~/.config/Claude/claude_desktop_config.json` |

For Windows paths in JSON, use forward slashes or escape each backslash. See the [local MCP connection guide](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

### Codex

From the built checkout in a POSIX shell, register a local stdio server and confirm its configuration.

```bash
codex mcp add scryfall -- node "$PWD/dist/index.js"
codex mcp get scryfall
```

Open a new session and try the [rules lookup](#quick-start). For client-specific overrides, pass `--env KEY=VALUE` before `--` when adding the server.

### MCP Inspector and local development

The optional [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector) has its own Node.js requirements. The following example uses Inspector 2.20.0, which requires `^22.23.4 || ^24.22.1 || >=26.12.1`. It runs the quick-start lookup over stdio without opening a browser. The first run may prompt you to download the package.

```bash
npx @modelcontextprotocol/inspector@2.20.0 --cli node dist/index.js --method tools/call --tool-name query_rules --tool-arg query=702.9a --tool-arg context_lines=1
```

| Command | Use |
| --- | --- |
| `npm run inspector` | Launch the same Inspector version in a browser with the TypeScript stdio entrypoint. Use it to browse the tools and try calls interactively. |
| `npm run dev` | Run stdio from TypeScript. Restart after edits. The `tsx` watcher would consume incoming MCP messages as restart requests. |
| `npm run dev:http` | Run Streamable HTTP from TypeScript and restart automatically on edits. |
| `npm start` / `npm run start:http` | Run the compiled stdio or HTTP entrypoint. |

A stdio server waits for MCP messages and exits when its client closes input. A client configured to launch the server starts its own process. After changing source, rebuild with `npm run build` and restart any client or server using `dist/`.

### Local HTTP smoke test

Use a direct loopback listener with the default paths and no bearer token. The smoke client sends no authorization header. For a protected deployment, use an authenticated MCP client and keep the gateway controls in place.

**Terminal 1** — Start the server from the repository root and leave it running. At the default log level, wait for `scryfall-mcp HTTP server started`.

```bash
npm run dev:http:local
```

**Terminal 2** — In the same checkout, run the live check. It needs access to Scryfall.

```bash
npm run smoke:http
```

Expect a JSON summary with `"health": "healthy"`, `"toolCount": 15` and both `validate_brawl_commander` and `search_cards` in `exercisedTools`. The script checks health, initializes a session, sends `notifications/initialized`, lists tools, calls both tools and attempts to close the session even if a later check fails. Stop the server with Ctrl+C in terminal 1.

`dev:http:local` forces only `127.0.0.1:3000`. It still reads the other HTTP settings. The smoke script reads `MCP_HTTP_URL` from its process environment, defaults to `http://127.0.0.1:3000/mcp` and replaces a trailing `/mcp` with `/health` for the readiness probe. It does not preload `.env`. For a different port, start `npm run dev:http` with that port and set `MCP_HTTP_URL` accordingly. Use a separate client for unrelated custom routes.

### ChatGPT plugins

**Keep the unauthenticated listener private.** A tunnel can relay public traffic to loopback. A proxy can remove forwarding headers and rewrite the host, making remote calls indistinguishable from local ones. HTTPS alone does not restrict access.

For a public HTTPS endpoint, follow the [OpenAI authentication guide](https://developers.openai.com/plugins/build/auth). The server accepts a single static bearer token and provides no OAuth flow.

1. Configure an authenticating HTTPS gateway. Keep the upstream port and `/health` private. Reject unauthorized callers before forwarding any request.
2. Set a random private `HTTP_AUTH_TOKEN` on the server. Set `HTTP_TRUST_PROXY_TLS=true` only after configuring Transport Layer Security (TLS) at the gateway. This flag records your assertion. It does not enable encryption.
3. For authorized requests, have the gateway replace the upstream `Authorization` header with `Bearer <HTTP_AUTH_TOKEN>`. Keep the token out of URLs, widgets and client-facing code. Verify anonymous callers cannot initialize MCP or read health information.
4. In ChatGPT Plugins, choose **+** → **Add custom MCP server**, enter the gateway’s HTTPS `/mcp` URL and configure client authentication. Follow [OpenAI’s connection and testing guide](https://developers.openai.com/plugins/deploy/connect-chatgpt) to review the discovered tools.
5. After changing tool descriptors, widget resources or metadata, restart the server, select **Refresh** on the connection and retest in a new conversation.

Use [`show_card_search`](TOOLS.md#show_card_search) for a read-only card grid. Its Content Security Policy (CSP) restricts external image resources to `https://cards.scryfall.io`. The widget displays follow-up search failures so you can correct the query or retry.

## Tool reference

The [tool reference](TOOLS.md) includes an example for every tool. Use `tools/list` to discover input and output schemas. Check `isError` before reading `structuredContent`. Successful calls also return text. [Price comparisons](TOOLS.md#get_card_prices) and their failure notices appear only in that text.

| Task | Tools |
| --- | --- |
| Find cards or sets | [`search_cards`](TOOLS.md#search_cards), [`build_scryfall_query`](TOOLS.md#build_scryfall_query), [`random_card`](TOOLS.md#random_card), [`search_sets`](TOOLS.md#search_sets), [`show_card_search`](TOOLS.md#show_card_search) |
| Check a card, price or rule | [`get_card`](TOOLS.md#get_card), [`get_card_prices`](TOOLS.md#get_card_prices), [`query_rules`](TOOLS.md#query_rules) |
| Find deck candidates | [`search_format_staples`](TOOLS.md#search_format_staples), [`search_alternatives`](TOOLS.md#search_alternatives), [`find_synergistic_cards`](TOOLS.md#find_synergistic_cards) |
| Evaluate a deck | [`validate_brawl_commander`](TOOLS.md#validate_brawl_commander), [`batch_card_analysis`](TOOLS.md#batch_card_analysis), [`analyze_deck_composition`](TOOLS.md#analyze_deck_composition), [`suggest_mana_base`](TOOLS.md#suggest_mana_base) |

## Resources and prompts

Use `resources/list` to discover these URIs and `resources/read` to retrieve one.

| URI | Contents |
| --- | --- |
| `card-database://bulk` | First page of selected fields from the Oracle Cards snapshot. Use [`get_card_prices`](TOOLS.md#get_card_prices) for current quotes. |
| `set-database://all` | Cached set list with metadata and icons. |
| `ui://widget/card-search.html` | ChatGPT widget template for `show_card_search`. |

### Read a complete Oracle snapshot

1. Start at `card-database://bulk`. Each page contains up to 250 cards and at most 512 KiB of serialized card data before MCP framing. A single oversized card produces an error.
2. Append `data` in order. While `has_more` is true, read the exact URI in `next_page`. Small snapshots fit in one response.
3. Check the one-based `page`, `page_count`, `snapshot_id` and Scryfall `updated_at`. If a link expires or the snapshot changes, discard the partial result and restart at the root URI.
4. Compare your assembled card count with `total_cards`.

### Request a prompt

Use `prompts/list` for argument descriptions and `prompts/get` for a prompt to pass to your model. Arguments are strings. The model generates the analysis or deck guide.

| Prompt | Required arguments | Optional arguments |
| --- | --- | --- |
| `analyze_card` | `card_identifier` | `format` (default `modern`), `analysis_depth` (default `detailed`) |
| `build_deck` | `card_identifier`, `format` | `budget`, `playstyle`, `competitive_level` |

For example, request `analyze_card` with `card_identifier` set to `Lightning Bolt` and `format` set to `modern`. It reports the requested legality, including restricted, banned, unavailable or unknown status. `build_deck` rejects a banned or `not_legal` focus card and reports missing legality data. Invalid arguments produce the MCP invalid-parameters error. Upstream errors include safe status or retry information.

## Deckbuilding

1. **Choose the card pool.** [Check a Brawl commander](TOOLS.md#validate_brawl_commander) for eligibility. In candidate searches, `commander` supplies color context only. Set `arena_only: true` in [synergy searches](TOOLS.md#find_synergistic_cards) when you need Arena cards.
2. **Import the list.** [Analyze deck composition](TOOLS.md#analyze_deck_composition) from plain text or an Arena, Moxfield or Archidekt export. Only commanders and the mainboard contribute to the totals. Check `diagnostics`, `unresolved` and `warnings` before using the report.
3. **Check the price evidence.** Compare the known nonfoil USD subtotal with the number of priced copies. [Reprint suggestions](TOOLS.md#deck-cost-and-reprints) retain the same card. [Alternative searches](TOOLS.md#search_alternatives) look for other cards with similar roles.
4. **Plan the mana base.** [Choose a supported input combination](TOOLS.md#suggest_mana_base). A partial list can reveal source shortfalls. Casting estimates require a full Commander library.

## Configuration

Defaults are in [.env.example](.env.example). To customize a checkout, copy that file to `.env` if you do not already have one. The npm development and start scripts and `npm run inspector` preload `.env`. Explicit process variables take precedence. When a client launches `node dist/index.js` directly, supply overrides in the client’s environment. Restart after changes.

### Scryfall, cache and logging

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `SCRYFALL_USER_AGENT` | `ScryfallMCPServer/<version>` | Leave blank for the built-in version. A custom value must be 5–200 characters. Identify your application and include a contact or repository when possible. |
| `RATE_LIMIT_MS` | `100` | 100–5,000 ms between general request starts. [Card endpoints](#requests-and-retries) have a higher minimum. |
| `RATE_LIMIT_QUEUE_MAX` | `500` | 10–50,000 pending operations. |
| `SCRYFALL_TIMEOUT_MS` | `15000` | 1,000–300,000 ms for a Scryfall API request. |
| `CACHE_MAX_SIZE` | `10000` | 100–1,000,000 cache entries. |
| `CACHE_MAX_MEMORY_MB` | `100` | 10–10,000 MiB of estimated cache storage. Larger bulk snapshots use temporary disk storage. |
| `LOG_LEVEL` | `info` | Pino threshold. Choose `trace`, `debug`, `info`, `warn`, `error` or `fatal`. |
| `NODE_ENV` | `development` | `development` uses pretty logs. `production` and `test` use structured logs. |
| `HEALTHCHECK_DEEP` | `false` | `true` requests an uncached random card on each [health check](#health-and-monitoring). |

### Streamable HTTP settings

| Variable | Default | Accepted values and effect |
| --- | --- | --- |
| `HTTP_HOST` | `127.0.0.1` | Bind address, 1–255 characters. For remote access, follow the [gateway instructions](#chatgpt-plugins). |
| `HTTP_PORT` | `3000` | Listen port, 1–65,535. |
| `HTTP_MCP_PATH` | `/mcp` | Path for POST, GET and DELETE, 1–100 characters. Use a leading slash. |
| `HTTP_HEALTH_PATH` | `/health` | Readiness path, 1–100 characters. Use a leading slash and a path distinct from the MCP path. |
| `HTTP_MAX_BODY_BYTES` | `1048576` | 1,024–10,485,760 bytes per MCP POST. |
| `HTTP_SESSION_IDLE_MS` | `1800000` | 1–86,400,000 ms before an idle session is eligible for cleanup. |
| `HTTP_SESSION_CLEANUP_INTERVAL_MS` | `60000` | 1–3,600,000 ms between cleanup checks. |
| `HTTP_MAX_SESSIONS` | `100` | 1–10,000 sessions, including those initializing. |
| `HTTP_AUTH_TOKEN` | Unset | Private bearer token for both MCP and health requests. Leave unset only for direct loopback use. |
| `HTTP_TRUST_PROXY_TLS` | `false` | `true` asserts that the gateway handles TLS and requires a token. |
| `HTTP_ALLOWED_ORIGINS` | Unset | Comma-separated exact browser origins. By default only loopback origins pass when an `Origin` header is present. |

Non-loopback bindings, public hostnames and requests with `Forwarded` or `X-Forwarded-*` headers require **both** a token and `HTTP_TRUST_PROXY_TLS=true`, even when the gateway connects to loopback. An origin allowlist does not authenticate callers.

## Operations

### Requests and retries

The shared queue processes one Scryfall API request at a time per server instance. General requests start at least 100 ms apart. The minimum is 500 ms for `/cards/search`, `/cards/named`, `/cards/random` and `/cards/collection`. Raising `RATE_LIMIT_MS` can slow requests further.

After HTTP 429, the queue waits at least 30 seconds. A longer `Retry-After` in seconds or HTTP-date form extends the wait, even on a non-JSON response. The caller decides when to retry. A throttled batch stops pending lookups for that batch. Other callers keep their shared work. Check for partial analysis before retrying.

Cancelling a tool, prompt or resource read stops its queued work. A shared lookup continues while another caller needs it. Cancelling the last reader of a bulk rebuild stops streaming and removes the incomplete snapshot. Shutdown waits for cleanup.

### Caching and refresh

Cache limits apply across entries. A resource read triggers a refresh check when its interval has elapsed. **Idle servers do not refresh snapshots in the background.**

| Data | Reuse and refresh |
| --- | --- |
| Search results | 30 minutes per upstream page. Identical upstream requests share cached or pending results across page sizes. |
| Card details and rulings | Separate 24-hour entries. Details and prompts suppress prices older than six hours. |
| Card prices | Six hours for quotes, alternative targets, batch pricing and deck costs. Exact and fuzzy lookups use distinct keys. |
| Oracle Cards | Reads check metadata after 24 hours. A snapshot can remain available for up to 48 hours after a successful build or revalidation. |
| Sets | Reads check for refresh after a week. Serialized snapshots and underlying fallback data can remain available for up to four weeks. Rebuilding from retained data preserves the original timestamp. |

If a set or bulk refresh fails, a read can return a retained snapshot. The next read after five minutes retries the refresh. Bulk rebuilds stream through a temporary file and use an index for paged reads from memory or disk. In-process callers of `CardDatabaseResource.getData()` must allow memory for the entire serialized snapshot. See [Scryfall API compliance](SCRYFALL_COMPLIANCE.md) for archive validation, request headers and image attribution.

### HTTP sessions and limits

Send `initialize` without a session ID, then reuse the returned `Mcp-Session-Id` header. An active POST keeps the session alive. The idle timer restarts when the last POST finishes. A standalone GET stream can expire.

The default POST limit is 1 MiB. Before the MCP software development kit (SDK) validates a request, the HTTP entrypoint rejects JSON with more than 10,000 array elements and object keys combined. The SDK also caps batches at 100 messages.

### Health and monitoring

`GET /health` returns HTTP 200 for healthy service and 503 for degraded service, including an open Scryfall circuit breaker. By default the check tests the cache and rate limiter. It cannot confirm live Scryfall connectivity.

With `HEALTHCHECK_DEEP=true`, every probe requests an uncached card from `/cards/random` through the shared queue. Frequent probes consume the same request budget as tool calls. Keep routine polling shallow and use deep checks when you need to verify upstream access.

In-process callers can use `ScryfallMCPServer.healthCheck()` and `getStatus()`. Monitoring counts tool results with `isError: true` under `TOOL_RESULT_ERROR`. Tool and prompt dispatcher logs omit caller argument objects, including serialized failure details.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing entrypoint or old tools | Run `npm run build`, check the absolute path and restart the client. Refresh the ChatGPT connection after metadata changes. |
| Rules file unavailable | Restore `mtgrules.txt` at the repository root and restart the server. |
| Smoke test stalls or cannot connect | Keep the server running in terminal 1. Check the endpoint and the [smoke script prerequisites](#local-http-smoke-test) in terminal 2. |
| HTTP 401 or 403 | Check the bearer token, host, origin and gateway configuration. The smoke script cannot authenticate. |
| HTTP 400 or 413 | Check the URL, Host header, JSON syntax, required session ID, request size and [structural limits](#http-sessions-and-limits). |
| HTTP 404 for an old session | Initialize a new session without the previous ID. |
| HTTP 503 | On `/health`, inspect the degraded service. On initialization, check session capacity and respect `Retry-After`. |
| Connector fails to parse JSON-RPC or server-sent events (SSE) | Run the [local smoke test](#local-http-smoke-test). Compare its output with the connector error and check whether a gateway changed the response. |
| Partial results or throttling | Inspect `warnings` and text for missing data and retry guidance. Follow the [cooldown](#requests-and-retries). |

## Contributing, security and license

- [Project purpose](PURPOSE.md) explains the scope and reliability goals.
- [Contributing](CONTRIBUTING.md) covers validation, [optional Vitest UI setup](CONTRIBUTING.md#tests) and updating the rules. Use `npm run lint:fix` to apply automatic lint fixes and review the diff.
- [Security policy](SECURITY.md) explains private reporting and deployment boundaries.
- [Scryfall API compliance](SCRYFALL_COMPLIANCE.md) covers request limits, caching and attribution.

The structured tool contracts, optional rulings, deckbuilding improvements and regression tests adapt work from [Principe1218’s fork](https://github.com/Principe1218/scryfall-mcp-deckbuilding/tree/b4b03a6921afb3a57d8b70f4896f4d1cefe81c4b).

Released under the [MIT License](LICENSE).
