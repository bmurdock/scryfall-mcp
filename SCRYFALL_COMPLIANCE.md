# Scryfall API Compliance Guide

This document describes the compliance-related behavior that exists in the current implementation. It is intentionally narrower than a legal policy document.

## What The Server Does Today

### Request Headers

- Sends `Accept: application/json` on JSON API requests.
- Sends a configurable `User-Agent` header on Scryfall requests.
- Uses HTTPS for Scryfall API traffic.

The default `User-Agent` is `ScryfallMCPServer/<APP_VERSION>`, derived from `src/version.ts`. Set `SCRYFALL_USER_AGENT` to override it; `.env.example` documents that override. Scryfall asks API clients to send an accurate user agent for the actual usage context, preferably including an application or script name, version, and contact or repository information.

### Rate Limiting

- Enforces at least 100 ms between general API request starts, including when `RATE_LIMIT_MS` is configured below 100.
- Enforces a 500 ms minimum interval for Scryfall's documented 2/sec endpoints: `/cards/search`, `/cards/named`, `/cards/random`, and `/cards/collection`.
- Sends up to 75 uncached names per [collection request](https://scryfall.com/docs/api/cards/collection) as a JSON POST through the shared client. Returned names and face names identify matches. Only explicit misses can trigger a fuzzy fallback.
- Named Commander land recommendations require `named_lands: true` and use at most two card searches. Budget reprint suggestions check up to five entries only when a price constraint is exceeded and a format is supplied. Both use the shared search cache and queue.
- `get_card` requests [rulings](https://scryfall.com/docs/api/rulings) only with `include_rulings: true`. It uses the general queue for at most one page per lookup. A 429 releases queued optional rulings requests with retry guidance. Required requests retain the shared cooldown.
- After a `429`, the shared limiter waits at least 30 seconds across API endpoints. A longer `Retry-After` extends this window. Missing, invalid, or shorter values retain the 30-second minimum.
- Tracks repeated failures and uses a circuit-breaker path to avoid hammering an unhealthy upstream.
- Treats direct bulk file downloads from Scryfall file origins separately from ordinary API traffic.

### Caching

Current cache durations in code:

- Card searches cache each upstream page for 30 minutes. Overlapping result windows share the same page and in-flight request when the final URL matches.
- Card details and optional rulings pages use separate cache keys with a 24-hour lifetime. Rulings use the resolved printing UUID and share in-flight requests. Failed and malformed responses are not cached.
- Card prices have a six-hour lifetime across quotes, alternative targets, batch pricing and deck analysis. Detail and prompt output suppress older quotes. Exact and fuzzy lookups have distinct cache keys.
- set-model data and normal refresh cadence: 1 week
- Serialized set snapshots and their underlying fallback data remain available for up to 4 weeks, subject to cache capacity.
- Bulk metadata is cached for 24 hours. Card snapshots in memory and on disk are available for up to 48 hours after a successful build or revalidation, subject to cache capacity.

Important implementation notes:

- the bulk endpoint supplies `jsonl_download_uri` for Oracle Cards. The client streams and decompresses gzip JSON Lines, checks each record, and publishes only completed snapshots. Legacy `download_uri` JSON arrays are also supported.
- set filtering is derived from one canonical cached `/sets` dataset
- when a scheduled set or bulk refresh fails, reads can serve an available stale snapshot and retry after 5 minutes
- MCP clients follow revision-specific pages of up to 250 cards or 512 KiB of serialized card data, whichever limit comes first
- oversized bulk snapshots are streamed through disk and retained on disk for warm reads when the serialized payload is too large for the configured in-memory cache

### Bulk Data

- Uses Scryfall bulk data for the card database resource.
- Treats bulk downloads separately from ordinary card-search traffic.
- Does not treat bulk prices as a storefront-grade source of truth; Scryfall documents bulk prices as stale after 24 hours.

### Images And Attribution

- Card detail responses include Scryfall source links and artist attribution when Scryfall provides them.
- The server returns Scryfall image URLs rather than transforming, watermarking, recoloring, or embedding modified image payloads.
- Consumers that render card images should preserve copyright, artist, and source context and avoid cropping, clipping, stretching, skewing, recoloring, watermarking, or implying non-Wizards ownership of card imagery.

## Developer Guidance

Do:

- keep using `ScryfallClient` instead of ad hoc fetch code
- preserve the configured `User-Agent`
- keep rate limiting and caching in place when adding new Scryfall-backed features
- prefer bulk data when the use case needs a large card corpus
- use fresh card API lookups, not bulk data, when a workflow needs current prices

Do not:

- bypass the shared rate limiter
- add duplicate network calls when existing code already fetched equivalent metadata
- treat filtered cache entries as reusable unless every result-affecting dimension is represented
- remove attribution or source links from card/image-facing output

## Useful Runtime Checks

The current public server helpers are:

```ts
const status = server.getStatus();
const health = await server.healthCheck();
```

`getStatus()` exposes cache, rate limiter, tool, resource, prompt, and monitoring state. `healthCheck()` performs the current health probe flow.

## Scope

This guide is about implementation behavior in this repository. It is not legal advice, and it does not replace Scryfall's own terms or documentation.

Primary external references:

- [Scryfall API Documentation](https://scryfall.com/docs/api)
- [Scryfall Bulk Data](https://scryfall.com/docs/api/bulk-data)
- [Scryfall Cards API](https://scryfall.com/docs/api/cards)
- [Scryfall Images](https://scryfall.com/docs/api/images)
- [Scryfall Terms](https://scryfall.com/docs/terms)
- [Scryfall FAQs](https://scryfall.com/docs/faqs)
- [Scryfall Privacy Policy](https://scryfall.com/docs/privacy)
