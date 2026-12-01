# Scryfall MCP Server

Scryfall-backed MCP server for Magic: The Gathering search, rules lookup, pricing, set discovery, and deckbuilding workflows.

The project currently supports:

- `stdio` as the primary transport for local MCP clients
- local-first Streamable HTTP via `src/http.ts`
- 15 MCP tools, 3 resources, and 2 prompts

## What It Exposes

### Tools

- `search_cards`: Run Scryfall card searches with paging, sorting, and optional price filtering.
- `get_card`: Fetch one card by name, set/collector number, or Scryfall ID.
- `get_card_prices`: Return price data with optional format context and alternatives.
- `random_card`: Get a random card with optional filters.
- `search_sets`: Search and filter Magic sets.
- `query_rules`: Search the local comprehensive rules file with context.
- `build_scryfall_query`: Convert natural language into an explainable Scryfall query.
- `search_format_staples`: Search format-legal candidates using disclosed price and ordering heuristics, not tournament metagame data.
- `search_alternatives`: Find candidates using price, type, and mana-value heuristics. Cheaper candidates cost at most 80% of the target price. Upgrade candidates cost at least 120%. Caller-supplied price bounds can narrow either search. Both comparisons require a target USD price. Verify that a candidate fills the intended role before treating it as a functional replacement.
- `find_synergistic_cards`: Find synergy pieces for a card, theme, or archetype. A card with a colorless identity defaults to colorless candidates.
- `batch_card_analysis`: Analyze multiple cards for legality, prices, synergy, or composition. Legality suggestions account for restricted-card copy limits. Price categories use the selected currency.
- `validate_brawl_commander`: Check Brawl and Standard Brawl commander eligibility, format legality, and Arena availability. Arena availability is checked across printings of the same Oracle card. Eligible types include legendary Vehicles and legendary Spacecraft with a power/toughness box.
- `analyze_deck_composition`: Evaluate deck lists for curve, colors, and structural issues.
- `suggest_mana_base`: Recommend land counts and fixing packages from color requirements.
- `show_card_search`: Render a ChatGPT Apps widget for visual Scryfall card search results.

### Resources

- `card-database://bulk`: Cached Oracle bulk snapshot.
- `set-database://all`: Cached set list snapshot.
- `ui://widget/card-search.html`: ChatGPT Apps widget template for `show_card_search`.

### Prompts

- `analyze_card`
- `build_deck`

## Transports

### STDIO

Recommended for Claude Desktop, Codex, MCP Inspector, and most local MCP clients.

```bash
npm run dev
```

```bash
npm start
```

### Streamable HTTP

Available as a separate entrypoint for local or explicitly controlled environments.

```bash
npm run dev:http
```

```bash
npm run start:http
```

For local MCP testing:

```bash
npm run dev:http:local
npm run smoke:http
```

The smoke test checks `/health`, performs MCP `initialize`, sends `notifications/initialized`, and verifies `tools/list`.
It also calls `validate_brawl_commander` and `search_cards`, then closes its MCP session, including when a check fails.

HTTP requests retain a default 1 MiB body limit (`HTTP_MAX_BODY_BYTES`). Before SDK
or tool validation, the HTTP entrypoint also rejects request JSON containing more
than 10,000 array elements and object keys in total. This applies across the whole
request, including batches; SDK 1.32.2 additionally caps batches at 100 messages.
The structural guard is iterative and applies to this project's low-level `Server`
handlers; it does not rely on the opt-in `McpServer.maxToolInputElements` option.

Current HTTP behavior:

- binds to `127.0.0.1` by default
- serves `POST|GET|DELETE` on `/mcp`
- serves `GET /health`
- rejects non-loopback `Origin` headers by default unless `HTTP_ALLOWED_ORIGINS` is set
- requires both `HTTP_AUTH_TOKEN` and `HTTP_TRUST_PROXY_TLS=true` when `HTTP_HOST` is not loopback; the latter is an operator assertion that a trusted HTTPS proxy or tunnel protects the plaintext listener
- limits active and initializing sessions with `HTTP_MAX_SESSIONS` (default `100`)

The HTTP entrypoint is useful today, but it is still documented conservatively. It is not presented here as a public-hosting story.

### ChatGPT App Development

The HTTP MCP endpoint can be connected to ChatGPT Developer Mode as a local app prototype. Start the server on loopback:

```bash
npm run dev:http:local
```

Expose that local endpoint with an HTTPS tunnel:

```bash
ngrok http 3000
```

Then connect the tunneled `https://.../mcp` URL in ChatGPT Developer Mode. Refresh the app after changing tool descriptors, widget resources, or metadata so ChatGPT reloads the current MCP surface.

The current ChatGPT-facing widget is `show_card_search`, which returns concise `structuredContent` for the model and renders `ui://widget/card-search.html` in ChatGPT. The widget is read-only against Scryfall, uses Scryfall image URLs, and keeps its CSP resource allowlist limited to `https://cards.scryfall.io`. If a follow-up search fails, the widget displays the error so you can correct the query or retry.

## Setup

### Prerequisites

- Node.js `^20.19.0`, `^22.13.0`, or `>=24.0.0`
- npm

### Install

```bash
git clone https://github.com/bmurdock/scryfall-mcp.git
cd scryfall-mcp
npm install
cp .env.example .env
```

The documented `npm run dev*`, `npm start`, and `npm run inspector` commands preload `.env`. Explicit process environment variables take precedence over values in that file. MCP clients that launch `dist/index.js` directly should provide overrides through their own `env` configuration.

### Validate

```bash
npm run lint
npm run type-check
npm test
npm run test:coverage
```

Lint rejects warnings. Tests capture application warning, error, and fatal logs;
failure-path tests declare expected diagnostics with `expectLog` from
`tests/helpers/expected-logs.ts`. Missing or unexpected diagnostics fail the test.

### Build

```bash
npm run build
```

## Common Commands

```bash
npm run dev
npm run dev:http
npm start
npm run start:http
npm test
npm run test:watch
npm run test:ui
npm run test:coverage
npm run lint
npm run lint:fix
npm run type-check
npm run inspector
```

## Configuration

See [.env.example](./.env.example) for the canonical values. The main variables in active use are:

- `SCRYFALL_USER_AGENT`
- `RATE_LIMIT_MS`
- `RATE_LIMIT_QUEUE_MAX`
- `SCRYFALL_TIMEOUT_MS`
- `CACHE_MAX_SIZE`
- `CACHE_MAX_MEMORY_MB`
- `LOG_LEVEL`
- `NODE_ENV`
- `HEALTHCHECK_DEEP`
- `HTTP_HOST`
- `HTTP_PORT`
- `HTTP_MCP_PATH`
- `HTTP_HEALTH_PATH`
- `HTTP_MAX_BODY_BYTES`
- `HTTP_SESSION_IDLE_MS`
- `HTTP_SESSION_CLEANUP_INTERVAL_MS`
- `HTTP_ALLOWED_ORIGINS`
- `HTTP_AUTH_TOKEN`
- `HTTP_TRUST_PROXY_TLS`
- `HTTP_MAX_SESSIONS`

Operational notes:

- `query_rules` accepts up to 2,000 characters and 32 distinct words. Results and empty searches include the effective date of the bundled rules. Flexible matching accepts literal terms such as `+1/+1` and `{T}` and requires every term. Numeric section filters search the numbered rules body. Unscoped matches identify the contents, glossary, or credits when applicable. Scans yield periodically to support cancellation.
- Search price bounds apply to the complete query, including all `OR` branches. Search inputs support mana-symbol braces, split-card separators, Unicode names, and the Scryfall self-reference operator (`o:~`). Tabs and line breaks can separate query terms. A first-page Scryfall search returning `404/not_found` produces a successful empty list for search consumers.
- Natural-language numeric price constraints require monetary context, such as `$`, `tix`, or `price`; power and mana comparisons are not treated as prices. For example, “power 3 or greater” yields `pow>=3`. Alternative queries preserve the requested format. Query testing retains any explicit `price_budget` cap and reports an adjustment only when the query changes.
- Natural-language queries preserve `€` price constraints and distinguish whole color words, negated colors, exact colors, and multicolor requests. Price explanations retain USD, EUR, or TIX units. A range such as “between $20 and $5” covers $5 through $20.
- Deck composition includes the Arena Deck and Commander sections and skips Sideboard and Companion. Each card contributes to every applicable type in the breakdown. Curve advice uses the nonland average mana value. Displayed curves include lands, and batch analysis groups all mana values of seven or more into one `7+` bucket.
- Scryfall API calls are globally serialized by the shared rate limiter. Batch tools may schedule multiple local lookups, but upstream Scryfall request completion remains one-at-a-time by design.
- The minimum interval between request starts is 100 ms for general API endpoints and 500 ms for `/cards/search`, `/cards/named`, `/cards/random`, and `/cards/collection`. Set `RATE_LIMIT_MS` higher to slow requests further.
- HTTP 429 responses are not retried automatically. The server records Scryfall's throttle window and delays the next request start so callers can decide whether to retry.
- Throttle windows accept both seconds and HTTP-date `Retry-After` values, including when a 429 response has a non-JSON body.
- `CACHE_MAX_MEMORY_MB` controls whether large in-memory snapshots, including `card-database://bulk`, can be retained. Bulk resource rebuilds stream to a temp file first; oversized snapshots remain on disk for warm reads instead of being retained in the cache. If a scheduled refresh fails, reads can serve the previous snapshot and retry after five minutes. Each MCP resource response still materializes the complete serialized bulk payload required by the resource protocol, so callers should allow memory proportional to that response size.
- Set snapshots are refreshed weekly. A stale snapshot may be retained for up to four weeks, subject to cache capacity, and served when a scheduled refresh fails; failed scheduled refreshes are retried after five minutes.
- Concurrent set-cache misses share one upstream fetch while applying each caller's filters separately. Set searches reject impossible calendar dates.
- Card detail output includes Scryfall source links and artist attribution when available. Consumers that render Scryfall image URLs should preserve copyright, artist, and source context and should not crop, distort, recolor, watermark, or imply ownership of card images.
- Non-English `get_card` lookups use Scryfall language codes, including `zhs`, `zht`, and `grc`, with its localized set/collector endpoint. Name and UUID lookups first resolve a printing, then request that printing in the selected language; unavailable translations return a lookup error.
- `get_card_prices` uses a separate six-hour cache, independent of the 24-hour card-detail cache.
- When requested price comparisons fail, `get_card_prices` retains the base price and identifies unavailable comparison categories. A throttled comparison stops further comparison requests and includes available retry guidance.
- Deck-list analysis resolves card names exactly first, then falls back to fuzzy lookup for exact misses and reports any fuzzy resolutions in the response. Input is bounded to 64 KiB, 100 unique names, 10,000 total cards, and 1,000 copies per entry.
- Cancelling an MCP tool, prompt, or resource read stops its queued Scryfall work. A lookup or resource read shared with another active caller continues until that caller completes or cancels. Bulk resource cancellation stops the stream and cleans up the incomplete snapshot; shutdown waits for active bulk rebuild cleanup.
- The stdio server shuts down when its client closes input. Malformed HTTP URLs or Host headers return HTTP 400 without terminating the server.
- Prompt validation errors retain their actionable message and use the MCP invalid-parameters error code. Upstream prompt errors include safe status or retry information.
- `suggest_mana_base` defaults to 100 cards for Commander and Brawl and 60 for Standard Brawl and the other supported formats. You can supply `deck_size` explicitly. The tool returns heuristic land counts and cycle categories. Verify individual cards for legality and color compatibility. All allocated slots are included, with a generic fixing category when no specific cycle is available. Special land requirements are currently unsupported and nonempty `special_requirements` inputs return a validation error.
- Deck-scale tools may return partial analysis or an explicit retry-after message when Scryfall throttles the underlying card lookups.
- An in-flight MCP POST keeps its session alive. The idle interval (`HTTP_SESSION_IDLE_MS`) starts again when the last POST finishes. A standalone GET event stream can expire after this interval. Cleanup checks run every `HTTP_SESSION_CLEANUP_INTERVAL_MS`.
- Requests with expired or unknown HTTP session IDs return 404; clients recover by initializing a new session without the old ID. Requests missing a required session ID return 400.
- Non-loopback HTTP bindings require bearer-token authentication and `HTTP_TRUST_PROXY_TLS=true`, which asserts that a trusted HTTPS proxy or tunnel protects the plaintext listener. Origin allowlists remain an additional browser policy, not an authentication mechanism.
- `GET /health` is a readiness check: it returns HTTP 503 when a required service is degraded, including while the Scryfall circuit breaker is open.

Example local HTTP startup:

```bash
HTTP_HOST=127.0.0.1 HTTP_PORT=3000 npm run start:http
```

## Example Tool Calls

### `build_scryfall_query`

```json
{
  "natural_query": "blue counterspells under $20 for modern",
  "optimize_for": "precision"
}
```

### `search_cards`

```json
{
  "query": "c:r t:instant mv=1",
  "limit": 10,
  "order": "name"
}
```

### `search_sets`

```json
{
  "type": "expansion",
  "released_after": "2020-01-01"
}
```

### `find_synergistic_cards`

```json
{
  "focus_card": "Obeka, Splitter of Seconds",
  "synergy_type": "theme",
  "format": "commander",
  "color_identity": "UBR",
  "limit": 12
}
```

For commander-like workflows, pass `color_identity` when the focus is a theme rather than a resolvable card. When the focus resolves to a card, the tool infers that card's color identity and filters final results by requested legality, Arena availability, and color identity.

### `analyze_deck_composition`

```json
{
  "deck_list": "4 Lightning Bolt\n4 Monastery Swiftspear\n20 Mountain",
  "format": "modern",
  "strategy": "aggro"
}
```

## Claude Desktop Integration

Add the built stdio entrypoint to your Claude Desktop configuration.

macOS path: `~/Library/Application Support/Claude/claude_desktop_config.json`

Windows path: `%APPDATA%/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "scryfall": {
      "command": "node",
      "args": ["/absolute/path/to/scryfall-mcp/dist/index.js"]
    }
  }
}
```

## Operational Notes

- Rate limiting is enforced in-process with a 100 ms default minimum interval between general Scryfall API requests and a 500 ms minimum for Scryfall's 2/sec card endpoints.
- Search responses, card details, prices, sets, and bulk snapshots are cached with bounded in-memory limits.
- The bulk card resource streams rebuilds through disk and stores a pre-serialized snapshot to keep repeated reads cheap. Cache retention is bounded, but producing a bulk resource response still requires the full serialized response text in process memory.
- Set filtering is derived from one canonical cached `/sets` dataset to avoid incorrect filtered cache reuse.
- The monitoring report counts tool responses with `isError: true` under `TOOL_RESULT_ERROR`. Tool and prompt dispatcher logs omit caller argument objects, including in serialized failure details.
- Health checks are available through `ScryfallMCPServer.healthCheck()` and the HTTP `/health` endpoint.
- If an MCP connector reports a JSON-RPC/SSE deserialization error, compare it against the raw HTTP smoke path:

```bash
npm run dev:http:local
npm run smoke:http
```

If the smoke command succeeds, capture the connector error text and the smoke output together; that separates local endpoint framing from connector-specific parsing.

## Documentation Map

Current source-of-truth docs:

- [PURPOSE.md](./PURPOSE.md)
- [CONTRIBUTING.md](./CONTRIBUTING.md)
- [SECURITY.md](./SECURITY.md)
- [SCRYFALL_COMPLIANCE.md](./SCRYFALL_COMPLIANCE.md)

## License

MIT
