# Scryfall MCP Server

Scryfall-backed MCP server for Magic: The Gathering search, rules lookup, pricing, set discovery, and deckbuilding workflows.

The project currently supports:

- `stdio` as the primary transport for local MCP clients
- local-first Streamable HTTP via `src/http.ts`
- 15 MCP tools, 3 resources, and 2 prompts

## What It Exposes

### Tools

- `search_cards`: Run Scryfall card searches with paging, sorting, and optional price filtering.
- `get_card` looks up a name, set/collector number or Scryfall ID. Set `include_rulings: true` for official Wizards rulings.
- `get_card_prices`: Return current quotes with optional format context and alternatives. Older clients can still pass `include_history` and receive an availability notice. No historical data is fetched.
- `random_card`: Get a random card with optional filters.
- `search_sets`: Search and filter Magic sets.
- `query_rules`: Search the local comprehensive rules file with context.
- `build_scryfall_query`: Convert natural language into an explainable Scryfall query.
- `search_format_staples` ranks a sample of format-legal candidates by role fit, mana cost and versatility. These are heuristics. The tool has no tournament results.
- `search_alternatives` uses type, mana value and detected roles by default. Cheaper candidates cost at most 80% of the target USD price. Upgrade candidates cost at least 120%. Explicit price bounds can narrow either search. Compare targets, costs and restrictions before choosing a replacement.
- `find_synergistic_cards` finds candidates for a card, theme or archetype. Results show the supporting query and reasoning.
- `batch_card_analysis`: Analyze multiple cards for legality, prices, synergy, or composition. Legality suggestions account for restricted-card copy limits. Price categories use the selected currency.
- `validate_brawl_commander`: Check Brawl and Standard Brawl commander eligibility, format legality, and Arena availability. Arena availability is checked across printings of the same Oracle card. Eligible types include legendary Vehicles and legendary Spacecraft with a power/toughness box.
- `analyze_deck_composition` reports active cards, nonland curve, role counts, potential interactions, Scryfall Game Changers and current nonfoil USD estimates.
- `suggest_mana_base` estimates land counts and fixing from color requirements, a commander or a Commander list. Lookups for priced lands are opt-in.
- `show_card_search`: Render a ChatGPT Apps widget for visual Scryfall card search results.

### Structured results

All 15 tools publish an `outputSchema` in `tools/list` and return `structuredContent` alongside text on success. Check `isError` first. Valid searches with no matches return empty lists. Deckbuilding tools include `warnings` and `recommendations` so clients can distinguish partial information from a complete result.

- `search_cards` also accepts `format: "json"` to serialize the same object into text. Use `include_multilingual: true` and `unique: "prints"` together to see localized printings. Card results include Scryfall `id`, `scryfall_uri`, `set`, `collector_number`, `lang`, and, when supplied, `oracle_id` and `printed_name`. The structured `legalities` map preserves banned and unavailable statuses. Human-readable lists of playable formats include legal and restricted entries.
- `get_card` accepts 3–8 alphanumeric characters in `set`. For an exact printing, pass a Scryfall ID or a set and collector number such as `plg25/1`. A selected face retains its printing ID. The default view includes both faces’ text and printed costs when present. The `fuzzy` flag and a text notice identify a name substitution. Optional `rulings` include up to one page of official entries for the resolved printing. Check `status` for `complete`, `partial`, `rate_limited` or `unavailable`. A failed rulings lookup preserves the card.
- `build_scryfall_query` reports `generated`, `partial`, or `unrecognized` in `status`. Review `unmatched` before using a partial interpretation. The `tested` flag records whether Scryfall returned a result count.

### Resources

- `card-database://bulk`: First page of the cached Oracle snapshot.
- `set-database://all`: Cached set list snapshot.
- `ui://widget/card-search.html`: ChatGPT Apps widget template for `show_card_search`.

#### Reading a complete Oracle snapshot

Read `card-database://bulk` with MCP `resources/read`. Small snapshots still return the complete `data` array in one response. Larger snapshots return up to 250 cards and 512 KiB of serialized card data per page, before MCP framing. `total_cards` counts the whole snapshot.

While `has_more` is true, read the exact URI in `next_page` and append that page’s `data` in order. Each page gives its one-based `page`, `page_count`, `snapshot_id`, and Scryfall `updated_at`. An expired link means you should discard the partial result and restart at the root URI. Compare the assembled count with `total_cards`. A single card larger than the page limit produces an explicit error.

### Prompts

- `analyze_card`
- `build_deck`

## Transports

Run `npm run build` after changing the source and before using `npm start`, `npm run start:http`, or an MCP client configured to run `dist/index.js`. Restart an already connected server to load the new build. The development commands below run TypeScript directly.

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
- requires both `HTTP_AUTH_TOKEN` and `HTTP_TRUST_PROXY_TLS=true` for non-loopback bindings and for requests with public hosts or forwarding headers, including requests to a loopback listener
- limits active and initializing sessions with `HTTP_MAX_SESSIONS` (default `100`)

Keep the default listener local. A proxy can rewrite the host and strip forwarding headers. The server cannot distinguish that traffic from local requests.

### ChatGPT App Development

Do **not** publish the unauthenticated local listener through a tunnel. Anyone able to reach it could start sessions and consume your Scryfall request budget. HTTPS alone leaves that access open.

For remote testing, place an authenticating HTTPS gateway in front of the private listener. This server accepts a single static bearer token and does not implement an OAuth flow. Follow the [ChatGPT authentication guide](https://developers.openai.com/apps-sdk/build/auth) to authenticate and authorize callers at the gateway.

1. Set a private, randomly generated `HTTP_AUTH_TOKEN` on the server and set `HTTP_TRUST_PROXY_TLS=true` only after configuring TLS on the gateway. The flag records your assertion. It does not enable TLS.
2. Keep the upstream port private. The gateway must reject unauthorized callers before forwarding, replace the upstream Authorization header with `Bearer <HTTP_AUTH_TOKEN>` only for authorized requests, and keep `/health` private. Keep that server token out of URLs, widgets, and client-facing code.
3. Verify that anonymous requests cannot initialize MCP or read health information. Connect the gateway’s HTTPS `/mcp` URL using [ChatGPT Developer Mode](https://developers.openai.com/apps-sdk/deploy/connect-chatgpt). Refresh the app after changing tool descriptors, widget resources, or metadata.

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
npm run type-check  # checks source and tests without emitting files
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

- Page numbers, result limits, `query_rules.context_lines` and `suggest_mana_base.deck_size` require whole numbers within the tool's published bounds. Omit an optional count to use its default.
- `search_cards` shares cached and pending Scryfall pages across different page sizes. For example, the first eight 20-card pages fit in one upstream page. Each caller receives only its requested results.
- `query_rules` accepts up to 2,000 characters and 32 distinct words. Flexible search recognizes questions such as “What does flying do?” and “How does first strike work?” It prioritizes matching headings and subrules, accepts `702.9a.`, and keeps `702.9` separate from `702.90`. Other searches require each term and support symbols such as `+1/+1` and `{T}`. Use `exact_match: true` for literal phrases. Numeric section filters search the numbered rules body. Results include the bundled rules’ effective date and up to ten matches with context. Scans yield periodically to support cancellation.
- Search price bounds apply to the complete query, including all `OR` branches. Search inputs support mana-symbol braces, split-card separators, Unicode names, and the Scryfall self-reference operator (`o:~`). Tabs and line breaks can separate query terms. A first-page Scryfall search returning `404/not_found` produces a successful empty list for search consumers.
- `build_scryfall_query` keeps the primary query and the `search_cards` example aligned. `optimize_for` prioritizes optional suggestions. Broader and narrower searches are labeled alternatives. Structured `format` and `price_budget` filters apply to every suggestion. `max_results` is an integer from 1 through 175 and sets the example's page size. It can trigger a narrower suggestion without changing primary eligibility.
- Query testing is off by default. With `test_query: true`, the tool tests a recognized primary query and at most one visible alternative after zero or unusually many matches. Counts and unavailable verification are reported separately. Set `include_alternatives: false` to test only the primary query. Parsing confidence is a heuristic about interpretation.
- A partial interpretation normally skips testing and the runnable example. A short positive phrase with a recognized keyword, such as “creatures with ninjutsu” or “black or red cards that give creatures infect”, can use an explicitly labeled Oracle-text fallback. `test_query: true` can test that one query while preserving format and budget. Review the matches for false positives. Ambiguous alternatives, exclusions and preferences never trigger this fallback.
- “Green creature spells under $5” becomes `c:g t:creature is:spell usd<5`. “Permanent spells” combines `is:spell` with `is:permanent`, which includes battles. The counterspell role in `search_format_staples` uses Scryfall’s `function:counterspell` tag.
- “Non-legendary creatures” excludes `t:legendary`. “Mono-red or mono-blue” means `(c=r OR c=u)`. “Mana value between 2 and 4” includes both endpoints. “Power 3+” means `pow>=3`.
- Numeric price constraints require monetary context such as `$`, `€`, `tix` or `price`. “Under” and “over” are strict. “At most” and “at least” include the boundary. “Between $20 and $5” covers $5 through $20. Qualitative terms such as “budget” use an estimated threshold when no amount is given.
- Numeric mana requests such as “mana value at most 3” use `cmc<=3`. A specific cost such as “mana cost {2}{U}” uses `mana=2U`. Use `search_cards` directly for alternative mana costs such as `(mana=2U OR mana=3U)`, complex mana symbols or nested Boolean criteria. Colors support whole words, exclusions, exact colors, alternatives and multicolor requests.
- Use “Modern and Legacy” for legality in both formats, “Modern or Legacy” for either, and “Standard Brawl” for `standardbrawl`. Put optional preferences last, for example “blue creatures, preferably under $3”. Archetype hints guide suggestions when explicit filters exist. Conflicting bounds or ambiguous format combinations return a diagnostic before searching.
- “Flying or trample” matches either [keyword ability](https://scryfall.com/docs/syntax#oracle). “No flying” becomes `-kw:flying`, so a card can still mention flying in its text. For text searches, use `search_cards` with `o:flying`. In “Modern or Legacy, preferably Standard or Pioneer”, the preferred suggestion requires legality in at least one format from each pair. Explicit price bounds take precedence over qualitative descriptions such as “cheap”.
- In “power 4 and toughness at least 1 and at most 3”, both bounds apply to toughness. “Power 3 and under” includes 3. “Power at least 3, $5 or less” keeps both the power minimum and the price ceiling. “Without instants or sorceries” excludes both types.
- With `format: "modern"`, “cards, preferably blue” searches for Modern-legal cards and suggests a blue subset. A structured `price_budget` can also supply the required filter.
- `find_synergistic_cards` counts eligible cards once across printings, excludes the focus card, and groups results by the search that found them. It tries up to 15 primary queries and, for a theme with no eligible matches, up to 6 fallback queries. With `synergy_type: "theme"`, a fuzzy match to a different card name cannot set the deck’s colors. It contributes Oracle-derived queries only if the requested theme has no eligible hits. An explicit `color_identity` takes precedence.
- Both deck and batch spell curves exclude front-face lands and group mana values of seven or more as `7+` in text. A spell with a modal land back contributes to the curve and to playable land sources. A land reached only by transforming does not count as a land drop. The type breakdown includes each applicable type once per copy.
- Synergy searches examine Oracle text across faces and show the query behind each candidate. Extra upkeeps can repeat drawbacks. Check the conditions and timing before using a suggestion. An unsupported pattern, a failed search, and a search with no results have distinct messages.
- Batch composition reports color symbols across printed costs. For a modal double-faced card these include both alternatives. The symbol count can exceed the mana required for one cast. Reversible printings repeat one card’s characteristics, so the tool counts their cost once.
- Brawl guidance uses `f:brawl game:arena` for 100 cards or `f:standardbrawl game:arena` for 60 cards. For a commander with no colors in its identity, see the basic-land exception in `query_rules` under `903.12e`. Standard mana suggestions reserve slots for fixing and supply a color- and format-filtered search so players can check the current card pool.
- Scryfall API calls are globally serialized by the shared rate limiter. Batch tools may schedule multiple local lookups, but upstream Scryfall request completion remains one-at-a-time by design.
- The minimum interval between request starts is 100 ms for general API endpoints and 500 ms for `/cards/search`, `/cards/named`, `/cards/random`, and `/cards/collection`. Set `RATE_LIMIT_MS` higher to slow requests further.
- HTTP 429 responses stop pending lookups for that batch. Other callers keep their shared lookups. The server honors the throttle window before starting another request and leaves retries to the caller.
- After a 429, the shared API queue waits at least 30 seconds. A longer `Retry-After` in seconds or HTTP-date form extends the wait, including on a non-JSON error response.
- `card-database://bulk` checks for updates daily. Snapshots can remain available for up to 48 hours after a successful build or revalidation, subject to cache capacity. Rebuilds stream to a temporary file. Snapshots that exceed the cache budget stay on disk with the same expiry. MCP reads use the page index built during streaming.
- The server reads `jsonl_download_uri` from Oracle Cards metadata, decompresses the gzip stream, and parses one card per line. Invalid or truncated archives cannot replace a complete snapshot. Older JSON array downloads remain supported.
- Set snapshots refresh weekly. The serialized snapshot and its underlying set data can remain available for up to four weeks, subject to cache capacity. Reconstructing the response from retained data preserves its original timestamp.
- When a scheduled set or bulk refresh fails, reads can serve a retained snapshot. The next read after five minutes retries the refresh.
- Concurrent set-cache misses share one upstream fetch while applying each caller's filters separately. Set searches reject impossible dates. `released_after` and `released_before` both exclude the specified date.
- Card detail output includes Scryfall source links and artist attribution when available. Consumers that render Scryfall image URLs should preserve copyright, artist, and source context and should not crop, distort, recolor, watermark, or imply ownership of card images.
- Non-English `get_card` lookups use Scryfall language codes, including `zhs`, `zht`, and `grc`, with its localized set/collector endpoint. Name and UUID lookups first resolve a printing, then request that printing in the selected language; unavailable translations return a lookup error.
- `get_card_prices`, alternative targets, batch pricing, budget suggestions and deck cost advice share six-hour price lookups. Quotes identify the printing and the server retrieval time where available. Search pages have a separate 30-minute lifetime. Card details retain their 24-hour cache, but stale prices are omitted from details and prompts after six hours.
- When requested price comparisons fail, `get_card_prices` retains the base price and identifies unavailable comparison categories. A throttled comparison stops further comparison requests and includes available retry guidance.
- Batch and deck analysis resolve names exactly first. Both disclose substitutions after a confirmed exact miss. Lists with more than four unique entries use Scryfall collections for uncached names in groups of up to 75. Identifiers and unmatched responses use individual lookups. Duplicate copies still count toward totals. Deck lists are bounded to 64 KiB, 100 distinct name and printing combinations, 10,000 total cards, and 1,000 copies per entry.
- In `analyze_deck_composition`, `1 Lightning Bolt (LEA) 161` requests that exact printing. Different editions are priced separately, and a missing printing remains unresolved. A name that disagrees with the requested printing produces a validation error. The report identifies name-based estimates and unavailable nonfoil USD prices.
- Cancelling an MCP tool, prompt, or resource read stops its queued Scryfall work. A lookup or resource read shared with another active caller continues until that caller completes or cancels. Bulk resource cancellation stops the stream and cleans up the incomplete snapshot; shutdown waits for active bulk rebuild cleanup.
- The stdio server shuts down when its client closes input. Malformed HTTP URLs or Host headers return HTTP 400 without terminating the server.
- Prompt validation errors use the MCP invalid-parameters error code. `analyze_card` preserves the requested format’s status, including restricted, banned, illegal and unknown cards. `build_deck` reports the card's `banned` or `not_legal` status and identifies formats with no legality information. Upstream prompt errors include safe status or retry information.
- `suggest_mana_base` defaults to 100 cards for Commander and Brawl and 60 for Standard Brawl and the other supported formats. `deck_size` overrides the default. Set `special_requirements: ["utility_lands"]` to reserve about 5% of the land slots for utility. Other special requirements return a validation error.
- Deck-scale tools may return partial analysis or an explicit retry-after message when Scryfall throttles the underlying card lookups.
- An in-flight MCP POST keeps its session alive. The idle interval (`HTTP_SESSION_IDLE_MS`) starts again when the last POST finishes. A standalone GET event stream can expire after this interval. Cleanup checks run every `HTTP_SESSION_CLEANUP_INTERVAL_MS`.
- Requests with expired or unknown HTTP session IDs return 404; clients recover by initializing a new session without the old ID. Requests missing a required session ID return 400.
- Protect remote access at an authenticating HTTPS gateway, including when forwarding to loopback. Browser origin allowlists do not authenticate callers. See [ChatGPT App Development](#chatgpt-app-development).
- `GET /health` is a readiness check: it returns HTTP 503 when a required service is degraded, including while the Scryfall circuit breaker is open.

Example local HTTP startup:

```bash
HTTP_HOST=127.0.0.1 HTTP_PORT=3000 npm run start:http
```

## Deckbuilding

### Commander and candidate searches

Pass an exact `commander` name or printing to `search_format_staples`, `search_alternatives`, `find_synergistic_cards` or `suggest_mana_base`. This defaults the format to Commander and supplies the deck’s color identity. Brawl and Standard Brawl also accept this option. A narrower `color_identity` (or `color_requirements` for mana) must fit that identity. A failed commander lookup stops the request. This supplies color context only. Use `validate_brawl_commander` for eligibility.

Without a commander, synergy and alternative searches infer colors from the focus or target only in Commander and Brawl formats. An explicit color filter takes precedence. Colorless uses `C`. A commander can also serve as the synergy focus.

- Staple tiers rank a sample of up to 175 cards. Commander uses EDHREC order for that sample. Other ranked formats start with recent releases. The budget tier uses the lower of $5 and `max_price`. The fringe tier orders by name.
- Alternatives prioritize the first recognized role and overlapping removal targets. A missing role falls back to type and mana value. Set `preserve_function: false` to skip these restrictions.
- Synergy and key-card explanations use Oracle text and distinct potential partners. Multiple printings and extra copies of one card do not add partners. `synergy_type: "combo"` searches for complementary effects. Check timing, costs and restrictions before assuming a loop works.

### Deck imports and cost

Use one card per line. The parser accepts plain lists and Arena, Moxfield and Archidekt text exports. `sections` preserves commander, mainboard, sideboard, companion and maybeboard rows with line numbers, tags and annotations. Only commanders and mainboard cards contribute to analysis. Mark partners on separate lines under `Commanders`. A set without a collector number produces a line diagnostic and a name-based estimate.

Review `diagnostics`, `unresolved` and `warnings` before acting on a report. Unresolved or fuzzy matches suppress deck recommendations and reprint searches. Role counts are estimated and may overlap. `game_changers` lists only active, exactly resolved cards flagged by Scryfall. Missing flags are left unknown. The report does not assign a power level or bracket.

`pricing.known_total` covers copies with usable nonfoil USD quotes. It is `null` when none are priced. Missing, stale, unresolved and fuzzy copies are excluded. An incomplete subtotal can establish that a deck is over `budget_usd`. Otherwise its budget status stays unknown until pricing is complete.

Set `budget_usd` for the active deck or `max_card_price` per copy. If a limit is exceeded and a format is provided, the tool can check cheaper, format-legal paper printings of **the same card**. `swap_limit` defaults to 3 entries, accepts 0–5 and disables searches at 0. The result includes printing evidence and savings for the requested quantities. Import diagnostics also disable these searches. The submitted list stays unchanged.

### Mana estimates

A color-only request such as `{"color_requirements":"BR","format":"commander"}` needs no network access. A `commander` or a `deck_list` requires card lookups. For Commander lists, mark the commanders or provide the colors. Use exact names or printings. Partial lists can show mana symbol counts, source requirements and shortfalls.

For a 100-card Commander deck with one marked commander and known spell mana values, the analyzer and planner adapt [Frank Karsten’s land estimate](https://www.tcgplayer.com/content/article/How-Many-Lands-Do-You-Need-in-Your-Deck-An-Updated-Analysis/cd1c1a24-d439-4a8e-b369-b936edb0b38a/). The planner also accepts `average_cmc` and `cheap_draw_ramp_count` for the 99. The estimate uses `31.42 + 3.13 × average_cmc − 0.28 × cheap_draw_ramp_count`. Each cheap draw or ramp spell counts once. Inferred counts include one-mana cycling. Spell-front modal lands receive a fractional credit of 0.74 for mythics or 0.38 otherwise. Round the result to 30–50 dedicated lands. Without those inputs, the planner uses its strategy estimate.

Source targets aim for 90% availability of the required symbols in isolation. For a full library of 99 cards, or 98 with partners, 4,096 reproducible simulations estimate whether lands can pay each supported front-face cost on turns 1–7. They assume the spell is available, a seven-card hand, one draw per turn and optimal land sequencing. They distinguish colorless, generic and two-color hybrid costs. They exclude mulligans, ramp, fetching, spending restrictions and alternate costs. Review `omitted_spells` and `assumptions` for limitations.

Only `named_lands: true` enables up to two searches for priced paper Commander lands. The per-land USD ceilings are $5 for `budget`, $15 for `moderate`, $50 for `expensive` and uncapped for `no_limit`. An optional `max_price` can lower that ceiling. Check `land_pricing.unfilled_slots` before using the subtotal. If no slots have quotes, `known_usd` is `null`.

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

For a theme, supply `color_identity` or `commander` to control deck colors. Synergy results respect the requested format, Arena availability and color identity.

### `analyze_deck_composition`

```json
{
  "deck_list": "Deck\n4 Lightning Bolt (M11) 149 #Burn\n4 Monastery Swiftspear\n20 Mountain\nSideboard\n2 Abrade",
  "format": "modern",
  "strategy": "aggro",
  "budget_usd": 25,
  "swap_limit": 1
}
```

### `suggest_mana_base`

```json
{
  "commander": "Krenko, Mob Boss",
  "budget": "budget",
  "named_lands": true,
  "max_price": 2,
  "special_requirements": ["utility_lands"]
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
- The bulk card resource reads indexed pages from memory or disk. In-process callers of `CardDatabaseResource.getData()` can still request the complete serialized snapshot and must budget memory for it.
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

## Credits

The structured tool contracts, optional rulings, deckbuilding improvements and regression tests adapt work from [Principe1218’s fork](https://github.com/Principe1218/scryfall-mcp-deckbuilding/tree/b4b03a6921afb3a57d8b70f4896f4d1cefe81c4b).

## License

MIT
