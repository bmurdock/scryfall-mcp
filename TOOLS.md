# Scryfall MCP tool reference

[Connect a client](README.md#client-integration) · [Search](#search-and-discovery) · [Cards and rules](#cards-prices-and-rules) · [Deck candidates](#deck-candidates) · [Deck analysis](#deck-analysis-and-mana)

Each JSON example is the `params` object for MCP `tools/call`. In a client that already has a tool selected, supply only the fields inside `arguments`. Use `tools/list` for the full `inputSchema` and `outputSchema` of each tool.

Check `isError` first. On success, read `structuredContent` for machine-readable fields and `content` for explanations. A search can succeed with no matching cards. An individual lookup can fail. For partial reports, check the tool’s warnings, diagnostics and text before using the results.

## Search and discovery

### `search_cards`

Run a [Scryfall query](https://scryfall.com/docs/syntax). This example finds red instants with mana value 1.

```json
{
  "name": "search_cards",
  "arguments": { "query": "c:r t:instant mv=1", "limit": 10, "order": "name" }
}
```

- `page` starts at 1. `limit` defaults to 20 and accepts integers from 1 to 175. Read `cards`, `total_cards`, `has_more` and `page_info`. The first eight 20-card pages fit in a single 175-card upstream page.
- `format: "json"` serializes the structured object into the text response too. For localized printings use `include_multilingual: true` and `unique: "prints"` together.
- `price_range` accepts inclusive `min` and `max` in `usd`, `eur` or `tix`. Bounds apply across all `OR` branches. `arena_only: true` adds `game:arena`.
- Queries support mana braces, split-card separators, Unicode names, tabs, line breaks and the self-reference operator `o:~`. A first-page Scryfall `404/not_found` returns an empty list.

Printing fields include `id`, `scryfall_uri`, `set`, `collector_number` and `lang`, plus `oracle_id` and `printed_name` when supplied. The `legalities` map preserves banned and unavailable statuses. Human-readable lists of playable formats include legal and restricted entries.

### `build_scryfall_query`

Translate a request into a query and inspect the interpretation before searching.

```json
{
  "name": "build_scryfall_query",
  "arguments": {
    "natural_query": "blue counterspells under $20 for modern",
    "optimize_for": "precision"
  }
}
```

Check `status` (`generated`, `partial` or `unrecognized`) and `unmatched`. Confidence estimates how well the parser understood the request. `tested` indicates whether Scryfall returned a count.

- `optimize_for` prioritizes suggestions. The primary query and runnable example stay aligned. Structured `format` and `price_budget` filters apply to every suggestion.
- `max_results` accepts 1–175 and sets the example page size. It can trigger a narrower suggestion without changing the primary criteria.
- Testing is off by default. `test_query: true` tests the recognized primary query and at most one displayed alternative after zero or unusually many matches. Set `include_alternatives: false` to test only the primary query.
- Partial interpretations normally omit testing and the runnable example. A short positive phrase such as “creatures with ninjutsu” can produce a labeled Oracle-text fallback. Testing that fallback preserves format and budget. Check for false positives. Exclusions, preferences and ambiguous alternatives prevent this fallback.

#### How the parser interprets common requests

| Request | Interpretation |
| --- | --- |
| Green creature spells under $5 | `c:g t:creature is:spell usd<5` |
| Permanent spells | Combines `is:spell` and `is:permanent`, including battles. |
| Non-legendary creatures | Excludes `t:legendary`. |
| Mono-red or mono-blue | `(c=r OR c=u)` |
| Mana value between 2 and 4 | Includes both endpoints. “At most 3” gives `cmc<=3`. |
| Mana cost {2}{U} | `mana=2U`. Use `search_cards` for alternative costs such as `(mana=2U OR mana=3U)`, complex symbols or nested Boolean criteria. |
| Power 3+ / power 3 and under | `pow>=3` / `pow<=3` |
| Power 4 and toughness at least 1 and at most 3 | Both bounds apply to toughness. |
| Power at least 3, $5 or less | Keeps the power minimum and price ceiling. |
| Without instants or sorceries | Excludes both types. |
| Flying or trample / no flying | Matches either keyword / excludes `kw:flying`. To find mentions of flying in Oracle text use `o:flying`. |
| Modern and Legacy / Modern or Legacy | Requires both formats / either format. Standard Brawl maps to `standardbrawl`. |
| Modern or Legacy, preferably Standard or Pioneer | The preferred suggestion requires a match from each pair. |

Include `$`, `€`, `tix` or a word such as “price” with numeric price requests. “Under” and “over” are strict. “At most”, “at least” and “between” include the boundary. “Between $20 and $5” covers $5 through $20. Explicit amounts take precedence over estimates for terms such as “budget”.

Put optional preferences last. With `format: "modern"`, “cards, preferably blue” searches Modern cards and suggests a blue subset. A structured `price_budget` can also supply the required filter. Archetype hints guide suggestions when explicit filters exist. Conflicting bounds and ambiguous format combinations produce a diagnostic before searching.

### `random_card`

Request one random card. Each call makes an uncached lookup.

```json
{
  "name": "random_card",
  "arguments": {
    "query": "t:creature",
    "rarity_preference": "rare",
    "price_range": { "max": 5, "currency": "usd" }
  }
}
```

`rarity_preference` requires the specified rarity. Price bounds include their endpoints, including zero. `exclude_reprints: true` requests first printings (`is:firstprint`) regardless of later reprints. `similar_to` matches name text. `archetype` adds a heuristic query filter. If no card matches, the tool returns an error.

### `search_sets`

Find sets by partial name or code, type and release date.

```json
{
  "name": "search_sets",
  "arguments": { "type": "expansion", "released_after": "2020-01-01" }
}
```

Use real calendar dates in `YYYY-MM-DD` form. `released_after` and `released_before` both exclude the given day. The result contains a `sets` array. Concurrent cache misses share one upstream set list and apply each caller’s filters separately.

### `show_card_search`

Display cards in the [ChatGPT widget](README.md#chatgpt-plugins). `limit` defaults to 8 and accepts 1–24.

```json
{
  "name": "show_card_search",
  "arguments": { "query": "t:legendary t:creature c:wu", "limit": 8 }
}
```

Read `cards`, `totalCards` and `hasMore`. The widget uses Scryfall image URLs and source links. Preserve [artist and source attribution](SCRYFALL_COMPLIANCE.md#images-and-attribution) when displaying images.

## Cards, prices and rules

### `get_card`

Look up a name, Scryfall UUID or `SET/NUMBER`. For example, request a specific printing and its official Wizards rulings.

```json
{
  "name": "get_card",
  "arguments": { "identifier": "m11/149", "include_rulings": true }
}
```

- Use `set` with a name to disambiguate it. Set codes accept 3–8 alphanumeric characters. For an exact printing, supply a UUID or set and collector number. Check `fuzzy` and the text notice for name substitutions.
- `lang` defaults to `en`. For other Scryfall codes, including `zhs`, `zht` and `grc`, a name or UUID first resolves a printing. The server then requests that printing in the chosen language. Missing translations produce a lookup error.
- The default view includes both faces’ text and printed costs when available. Select `face` as `front` or `back` to keep one face and its printing ID. Set `include_image: false` to omit the image URL.
- `include_rulings` defaults to false. When enabled, read `rulings.status` and `rulings.entries`. The tool retrieves up to one page. `partial` means more pages exist. `rate_limited` and `unavailable` preserve the card. `complete` can include an empty list.

### `get_card_prices`

Request a current quote for a name, set and collector number, or Scryfall UUID. Select `usd` (default), `eur` or `tix`.

```json
{
  "name": "get_card_prices",
  "arguments": {
    "card_identifier": "m11/149",
    "currency": "usd",
    "format_context": "modern",
    "include_alternatives": true
  }
}
```

| Where to look | What you receive |
| --- | --- |
| `structuredContent` | Base printing, `fuzzy`, selected `currency`, `prices` and, when available, `legalities` and `price_fetched_at`. The timestamp records server retrieval. |
| `content` text | Format commentary, lower- and higher-priced candidates, unavailable comparison categories and any comparison retry guidance. |

A comparison failure preserves the base quote. Throttling stops further comparisons. A successful base result alone cannot tell you whether comparisons succeeded. Use [`search_alternatives`](#search_alternatives) for structured candidate results with different matching criteria. Legacy `include_history: true` returns a text notice. The server fetches no price history.

### `query_rules`

Search the bundled rules without network access.

```json
{
  "name": "query_rules",
  "arguments": { "query": "How does first strike work?", "section": "7", "context_lines": 2 }
}
```

Queries accept up to 2,000 characters and 32 distinct words. Use a numeric section string to restrict the numbered rules body. `context_lines` accepts 1–10 and defaults to 3. The response includes `effective_date`, `total_matches` and up to ten `results` with context.

Flexible search prioritizes headings and subrules, accepts `702.9a.` and distinguishes `702.9` from `702.90`. Ordinary searches require each term and support symbols such as `+1/+1` and `{T}`. Use `exact_match: true` for a literal phrase. Long scans yield periodically so clients can cancel them.

## Deck candidates

Pass an exact `commander` name or printing to any of the next three tools or to [`suggest_mana_base`](#suggest_mana_base). This defaults the format to Commander and supplies the commander’s color identity. Brawl and Standard Brawl also accept this option. The lookup must succeed. It supplies color context only. Use [`validate_brawl_commander`](#validate_brawl_commander) for Brawl eligibility.

A narrower `color_identity` (`color_requirements` for mana) must fit that commander. Use `C` for colorless. Without a commander, alternatives and synergy searches infer identity from the target or focus only in Commander and Brawl formats. An explicit color filter takes precedence.

### `search_format_staples`

Find format-legal candidates by role, mana efficiency and versatility. Supply `format` or `commander`.

```json
{
  "name": "search_format_staples",
  "arguments": { "format": "modern", "role": "counterspells", "tier": "budget", "limit": 10 }
}
```

Ranked tiers sample up to 175 cards in EDHREC order for Commander and newest releases first for other formats. `competitive` favors mana efficiency, `top` favors versatility and `budget` caps the price at the lower of $5 and `max_price`. `fringe` orders by name. The counterspell role uses `function:counterspell`. Read `sampled`, `query` and `evidence` alongside `cards`. These are heuristics with no tournament data.

### `search_alternatives`

Find other cards for a target slot. Choose `similar`, `cheaper` or `upgrade`.

```json
{
  "name": "search_alternatives",
  "arguments": { "target_card": "Lightning Bolt", "direction": "similar", "format": "modern" }
}
```

The default search uses type, mana value and the first recognized role. Candidates with overlapping removal targets get priority. Without a recognized role, the search falls back to type and mana value. Use `preserve_function: false` to skip these restrictions.

`cheaper` requires a price at most 80% of the target USD quote. `upgrade` requires at least 120%. Both need a target quote. Explicit price bounds can narrow either search. Review `target`, `fuzzy`, `cards` and the supporting evidence. A higher price alone establishes no gameplay advantage.

### `find_synergistic_cards`

Find candidates for a card, theme or archetype. A commander can serve as the focus. **Arena filtering is opt-in.** Set `arena_only: true` to require Arena availability. With the default `false`, a format and color filter alone can admit paper-only cards.

```json
{
  "name": "find_synergistic_cards",
  "arguments": {
    "focus_card": "Obeka, Splitter of Seconds",
    "synergy_type": "theme",
    "format": "commander",
    "color_identity": "UBR",
    "arena_only": true,
    "limit": 12
  }
}
```

- For themes, supply `color_identity` or `commander` to control deck colors. A fuzzy match to a different name cannot set the theme’s colors. Its Oracle-derived queries are fallbacks only when the theme yields no eligible hits.
- The tool tries up to 15 primary queries and, for a theme without eligible hits, up to 6 fallback queries. It excludes the focus card, counts eligible cards once across printings and groups them by the search that found them.
- Review `query_count`, `failed_searches`, `warnings` and each card’s `evidence`. Unsupported patterns, failed searches and empty results have different messages.
- `synergy_type: "combo"` searches for complementary effects across faces. Check timing, costs and restrictions before assuming a loop works. Extra upkeeps can also repeat drawbacks.

## Deck analysis and mana

### `validate_brawl_commander`

Check commander eligibility, format legality and Arena availability separately.

```json
{
  "name": "validate_brawl_commander",
  "arguments": { "card_identifier": "sos/223", "format": "brawl" }
}
```

| Arena format | Deck size including commander | Scryfall filter |
| --- | --- | --- |
| `brawl` | 100 | `f:brawl game:arena` |
| `standardbrawl` | 60 | `f:standardbrawl game:arena` |

See `is_valid`, `commander_eligible`, `format_legal`, `arena_available` and `issues`. The front face must be legendary and qualify as a creature, planeswalker, Vehicle or Spacecraft. A Spacecraft qualifies through that type only if it has a power/toughness box. Arena availability is checked across printings of the same Oracle card. For the basic-land exception when the commander has no colors in its identity, look up `903.12e` with [`query_rules`](#query_rules).

### `batch_card_analysis`

Analyze 1–100 card names with `legality`, `prices`, `synergy`, `composition` or `comprehensive`. Repeated names represent multiple copies.

```json
{
  "name": "batch_card_analysis",
  "arguments": {
    "card_list": ["Lightning Bolt", "Lightning Bolt", "Mountain"],
    "analysis_type": "legality",
    "format": "modern",
    "include_suggestions": true
  }
}
```

Review `warnings` and the requested analysis sections. Legality suggestions account for restricted-card copy limits. Price categories use the requested currency. Composition counts symbols across both printed costs of modal double-faced cards, which can exceed the mana needed for one cast. Reversible printings count once.

#### Shared lookup and counting rules

Batch and deck analysis resolve names exactly first and disclose substitutions after a confirmed miss. Lists with more than four unique entries use collections of up to 75 uncached names. Printing identifiers and unmatched responses use individual lookups.

Spell curves exclude front-face lands and group mana values of seven or more as `7+` in text. A spell with a modal land back contributes to both the curve and playable land sources. A land reachable only by transforming cannot count as a land drop. Each applicable card type counts once per copy.

### `analyze_deck_composition`

Import one card per line from plain text, Arena, Moxfield or Archidekt. This partial example includes a printing, a tag and a sideboard.

```json
{
  "name": "analyze_deck_composition",
  "arguments": {
    "deck_list": "Deck\n4 Lightning Bolt (M11) 149 #Burn\n4 Monastery Swiftspear\n20 Mountain\nSideboard\n2 Abrade",
    "format": "modern",
    "strategy": "aggro",
    "budget_usd": 25,
    "swap_limit": 1
  }
}
```

- `sections` keeps commander, mainboard, sideboard, companion and maybeboard rows with line numbers, tags and annotations. Only commanders and mainboard cards contribute to analysis. Mark partners on separate lines under `Commanders`.
- Limit the list to 64 KiB of UTF-8 text. Active entries allow up to 100 distinct name and printing combinations, 10,000 total cards and 1,000 copies per entry.
- `1 Lightning Bolt (LEA) 161` selects an exact printing. A missing printing stays unresolved. A conflicting card name produces a validation error. A set without a collector number produces a line diagnostic and a name-based estimate.
- Review `diagnostics`, `unresolved` and `warnings`. Unresolved or fuzzy matches suppress recommendations and reprint searches. Roles are estimates and may overlap. Potential partners count once across printings and copies.
- `game_changers` lists active, exactly resolved cards flagged by Scryfall. Missing flags remain unknown. The tool assigns no power level or bracket.

#### Deck cost and reprints

`pricing.known_total` sums usable nonfoil USD quotes for the requested quantities. Editions are priced separately. Missing, stale, unresolved and fuzzy copies are excluded. The subtotal is `null` when no copies are priced. A partial subtotal can establish that a deck is over budget. Otherwise the budget status remains unknown until pricing is complete.

Set `budget_usd` for the active deck or `max_card_price` per copy. If a limit is exceeded and you provide `format`, the tool can check cheaper, format-legal paper printings of **the same card**. `swap_limit` defaults to 3 entries, accepts 0–5 and disables searches at 0. Import diagnostics also disable these searches. Review printing evidence and savings before making changes. The submitted list stays unchanged.

### `suggest_mana_base`

Estimate land counts, color distribution and fixing. For a plan without network access, supply colors alone.

```json
{
  "name": "suggest_mana_base",
  "arguments": { "color_requirements": "BR", "format": "commander" }
}
```

| Input | Supported combinations | What to expect |
| --- | --- | --- |
| `color_requirements` | With or without a format. Use `C` for colorless. | Category advice without lookups unless you also request a commander, a list or named lands. |
| `commander` | Commander (default), Brawl or Standard Brawl. | Exact lookup supplies colors. Any explicit colors must fit the commander. |
| `deck_list` | **Commander only, target `deck_size: 100`.** Omit both fields to use these defaults. The submitted list can be partial. | Exact lookups, symbol counts, source targets and shortfalls. Casting estimates require the full library. |
| `named_lands: true` | Commander only. Specify `format: "commander"` when using colors alone. | Up to two searches for priced paper lands. Only this mode accepts `max_price`. |

Without `deck_list`, `deck_size` accepts whole numbers from 40 to 250. It defaults to 100 for Commander and Brawl, 60 for Standard Brawl and other formats. `special_requirements: ["utility_lands"]` reserves about 5% of land slots. Other special requirements fail validation. For Standard, use the suggested color- and format-filtered search to check the current card pool.

For a list, use exact names or printings. Mark the commander, pass `commander` separately or supply `color_requirements`. Include at most 100 active cards counting commanders. For partners, mark two distinct commanders once each and omit the separate `commander` argument.

```json
{
  "name": "suggest_mana_base",
  "arguments": {
    "commander": "Krenko, Mob Boss",
    "budget": "budget",
    "named_lands": true,
    "max_price": 2,
    "special_requirements": ["utility_lands"]
  }
}
```

The USD ceilings per land are $5 for `budget`, $15 for `moderate` (default), $50 for `expensive` and uncapped for `no_limit`. `max_price` can lower the ceiling. Check `land_pricing.unfilled_slots` before relying on `land_pricing.known_usd`. The subtotal is `null` when no slots have quotes.

#### How land and casting estimates work

For a complete 100-card Commander deck with one marked commander and known spell mana values, the analyzer and planner adapt [Frank Karsten’s land estimate](https://www.tcgplayer.com/content/article/How-Many-Lands-Do-You-Need-in-Your-Deck-An-Updated-Analysis/cd1c1a24-d439-4a8e-b369-b936edb0b38a/). In `analyze_deck_composition`, set `format: "commander"` and resolve all active cards exactly. To use the formula manually in the planner, supply both `average_cmc` (average nonland mana value) and `cheap_draw_ramp_count` for the 99.

`31.42 + 3.13 × average_cmc − 0.28 × cheap_draw_ramp_count`

Count each qualifying cheap draw or ramp spell once per copy. Inferred counts include one-mana cycling. Subtract 0.74 per mythic spell-front modal land or 0.38 for other rarities, then round and limit the result to 30–50 dedicated lands. The planner falls back to a strategy estimate when the required inputs are missing.

Source targets aim for a 90% chance of seeing the required symbols in isolation. With a full library of 99 cards, or 98 with partners, 4,096 reproducible simulations estimate whether lands can pay supported front-face costs on turns 1–7. They assume the spell is available, a seven-card hand, one draw per turn and optimal land sequencing.

The simulations distinguish colorless, generic and two-color hybrid costs. They exclude mulligans, ramp, fetching, spending restrictions and alternate costs. Review `mana_sources.omitted_spells` and `mana_sources.assumptions` before using the probabilities.

[Return to the README](README.md)
