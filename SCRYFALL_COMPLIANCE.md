# Scryfall API compliance guide

This guide describes how the server uses Scryfall. For setup and defaults, see [configuration](README.md#configuration). Consult [Scryfall’s terms](https://scryfall.com/docs/terms) for usage requirements. This guide provides implementation details, not legal advice.

## Request headers

The shared `ScryfallClient` uses HTTPS and sends `Accept: application/json` on JSON API requests. The default `User-Agent` is `ScryfallMCPServer/<version>` from [src/version.ts](src/version.ts). Set `SCRYFALL_USER_AGENT` to identify your actual application or script. Include its version and a contact or repository when possible.

## Rate limiting

The shared queue serializes API requests within a server instance. See [Scryfall’s rate limits](https://scryfall.com/docs/api/rate-limits).

| Requests this server makes | Minimum interval between starts |
| --- | --- |
| `/cards/search`, `/cards/named`, `/cards/random`, `/cards/collection` | 500 ms |
| Other API endpoints used by this server | 100 ms |

`RATE_LIMIT_MS` can increase these intervals. On HTTP 429, the queue waits at least 30 seconds. A longer `Retry-After` extends the wait. Callers decide whether to retry. Repeated failures can open the circuit breaker. Direct bulk file downloads from Scryfall file origins are separate from ordinary API traffic.

### Request costs

- Batch and deck lookups send up to 75 uncached names per [collection request](https://scryfall.com/docs/api/cards/collection). The client matches returned names and face names. Only confirmed misses can trigger fuzzy fallback.
- [Named Commander lands](TOOLS.md#suggest_mana_base) require `named_lands: true` and use at most two searches. [Budget reprint searches](TOOLS.md#deck-cost-and-reprints) check up to five entries when a price limit is exceeded and a format is supplied. Both use the shared search cache and queue.
- [Card rulings](https://scryfall.com/docs/api/rulings) require `include_rulings: true` on `get_card` and use at most one page per lookup. A 429 releases queued optional rulings lookups with retry guidance. Required requests observe the shared cooldown.
- Each [deep health check](README.md#health-and-monitoring) consumes a live `/cards/random` request when the upstream is available. Leave `HEALTHCHECK_DEEP=false` for routine polling.

## Caching

See the [cache lifetime table](README.md#caching-and-refresh) for durations. Preserve the following distinctions when adding tools.

- Card searches share a cached page or in-flight request when the final URL matches. Include every result-affecting input in the cache key.
- Card details and rulings have separate keys. Rulings share in-flight requests by resolved printing UUID. Failed and malformed rulings responses are never cached.
- Prices have a shorter lifetime than details. Detail and prompt output suppress expired quotes. Exact and fuzzy lookups use distinct keys.
- Set filtering uses one canonical `/sets` dataset. Set and bulk reads check for refresh after a week and a day respectively. There is no background refresh job. After a failed refresh, reads can serve retained data and retry on the first read after five minutes.

## Bulk data

Use [bulk data](https://scryfall.com/docs/api/bulk-data) for large card collections. Scryfall considers bulk prices stale after 24 hours. Use [`get_card_prices`](TOOLS.md#get_card_prices) for current quotes.

The server streams the Oracle Cards archive from `jsonl_download_uri`, decompresses gzip JSON Lines and checks each record before publishing the new snapshot. It also accepts legacy `download_uri` JSON arrays. Invalid or truncated archives cannot replace a complete snapshot.

Rebuilds use a temporary file. Snapshots larger than the in-memory cache budget remain on disk for paged reads. MCP clients [follow snapshot-specific links](README.md#read-a-complete-oracle-snapshot) with up to 250 cards or 512 KiB of serialized card data per page, whichever limit comes first.

## Images and attribution

Card details include Scryfall source links and artist attribution when available. The server returns Scryfall image URLs. When displaying [card images](https://scryfall.com/docs/api/images), preserve copyright, artist and source context. Avoid cropping, clipping, stretching, skewing, recoloring, watermarking or implying ownership of the artwork.

## Developer checks

Use `ScryfallClient` for new lookups. Preserve configured headers, pacing, cache bounds and source links. Reuse available metadata and avoid duplicate requests. For a `ScryfallMCPServer` instance named `server`, inspect its services with these calls.

```ts
const status = server.getStatus();
const health = await server.healthCheck();
```

`getStatus()` reports cache, rate limiter, tool, resource, prompt and monitoring state. `healthCheck()` runs the configured readiness checks.

For further details, consult the [Scryfall API overview](https://scryfall.com/docs/api), [cards API](https://scryfall.com/docs/api/cards), [FAQs](https://scryfall.com/docs/faqs) and [privacy policy](https://scryfall.com/docs/privacy).
