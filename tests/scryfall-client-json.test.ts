import { priceObservation } from "../src/services/card-lookup.js";
import { expectLog } from "./helpers/expected-logs.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheService } from "../src/services/cache-service.js";
import { RateLimiter } from "../src/services/rate-limiter.js";
import { ScryfallClient } from "../src/services/scryfall-client.js";
import type { ScryfallCard, ScryfallSearchResponse } from "../src/types/scryfall-api.js";
import { SearchCardsTool } from "../src/tools/search-cards.js";
import { ShowCardSearchTool } from "../src/tools/show-card-search.js";
import { FindSynergisticCardsTool } from "../src/tools/find-synergistic-cards.js";
import { AnalyzeDeckCompositionTool } from "../src/tools/analyze-deck-composition.js";

function createCard(): ScryfallCard {
  return {
    object: "card",
    id: "card-1",
    oracle_id: "oracle-1",
    name: "Card 1",
    lang: "en",
    released_at: "2026-04-22",
    uri: "https://api.scryfall.com/cards/card-1",
    scryfall_uri: "https://scryfall.com/card/tst/1/card-1",
    layout: "normal",
    highres_image: true,
    image_status: "highres_scan",
    cmc: 1,
    type_line: "Creature — Test",
    colors: ["U"],
    color_identity: ["U"],
    keywords: [],
    legalities: {
      standard: "legal",
      future: "legal",
      historic: "legal",
      timeless: "legal",
      gladiator: "legal",
      pioneer: "legal",
      modern: "legal",
      legacy: "legal",
      pauper: "legal",
      vintage: "legal",
      penny: "legal",
      commander: "legal",
      oathbreaker: "legal",
      standardbrawl: "legal",
      brawl: "legal",
      competitivebrawl: "legal",
      tlr: "legal",
      alchemy: "legal",
      paupercommander: "legal",
      duel: "legal",
      oldschool: "legal",
      premodern: "legal",
      predh: "legal",
    },
    games: ["paper"],
    reserved: false,
    foil: true,
    nonfoil: true,
    finishes: ["foil", "nonfoil"],
    oversized: false,
    promo: false,
    reprint: false,
    variation: false,
    set_id: "set-id",
    set: "tst",
    set_name: "Test Set",
    set_type: "expansion",
    set_uri: "https://api.scryfall.com/sets/tst",
    set_search_uri: "https://api.scryfall.com/cards/search?order=set&q=e%3Atst&unique=prints",
    scryfall_set_uri: "https://scryfall.com/sets/tst",
    rulings_uri: "https://api.scryfall.com/cards/card-1/rulings",
    prints_search_uri: "https://api.scryfall.com/cards/search?order=released&q=oracleid%3Aoracle-1&unique=prints",
    collector_number: "1",
    digital: false,
    rarity: "common",
    border_color: "black",
    frame: "1993",
    full_art: false,
    textless: false,
    booster: true,
    story_spotlight: false,
    prices: {},
    related_uris: {},
  };
}

describe("ScryfallClient JSON parsing", () => {
  let cache: CacheService;
  let fetchMock: ReturnType<typeof vi.fn>;
  let rateLimiter: {
    execute: ReturnType<typeof vi.fn>;
    recordSuccess: ReturnType<typeof vi.fn>;
    recordError: ReturnType<typeof vi.fn>;
    handleRateLimitResponse: ReturnType<typeof vi.fn>;
    isCircuitOpen: ReturnType<typeof vi.fn>;
  };

  function createClient(): ScryfallClient {
    return new ScryfallClient(rateLimiter as never, cache);
  }

  beforeEach(() => {
    cache = new CacheService(60_000, 100, 25);
    fetchMock = vi.fn();
    rateLimiter = {
      execute: vi.fn(async (operation: () => Promise<unknown>) => operation()),
      recordSuccess: vi.fn(),
      recordError: vi.fn(),
      handleRateLimitResponse: vi.fn(),
      isCircuitOpen: vi.fn().mockReturnValue(false),
    };
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cache.destroy();
    vi.unstubAllGlobals();
  });

  it("parses successful JSON responses without requiring response.clone()", async () => {
    const payload: ScryfallSearchResponse = {
      object: "list",
      total_cards: 1,
      has_more: false,
      data: [createCard()],
    };

    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(payload),
    });

    const client = createClient();

    await expect(client.searchCards({ query: "type:creature", limit: 1, page: 1 })).resolves.toMatchObject({
      total_cards: 1,
      has_more: false,
    });
  });

  it("retains the original search quote timestamp on cache hits", async () => {
    const card = createCard();
    fetchMock.mockResolvedValue({
      status: 200, ok: true, headers: new Headers(),
      json: async () => ({ object: "list", total_cards: 1, has_more: false, data: [card] }),
    });
    const client = createClient();
    const query = { query: "t:land" };
    const first = await client.searchCards(query);
    const observed = priceObservation(first.data[0]).fetchedAt;
    expect(observed).toBeDefined();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    try {
      const cached = await client.searchCards(query);
      expect(priceObservation(cached.data[0]).fetchedAt).toBe(observed);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("requests endpoint-specific Scryfall pacing from the shared rate limiter", async () => {
    const payload: ScryfallSearchResponse = {
      object: "list",
      total_cards: 1,
      has_more: false,
      data: [createCard()],
    };
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(payload),
    });
    const requestedIntervals: Array<number | undefined> = [];
    rateLimiter.execute.mockImplementation(async (
      operation: () => Promise<unknown>,
      options?: { minIntervalMs?: number }
    ) => {
      requestedIntervals.push(options?.minIntervalMs);
      return operation();
    });
    const client = createClient();

    await client.searchCards({ query: "type:creature", limit: 1 });
    await client.getCard({ identifier: "Lightning Bolt" });
    await client.getRandomCard();

    expect(requestedIntervals).toEqual([500, 500, 500]);
  });

  it("does not destroy injected cache and rate limiter services", () => {
    const destroyCache = vi.spyOn(cache, "destroy");
    const resetRateLimiter = vi.fn();
    rateLimiter = {
      ...rateLimiter,
      reset: resetRateLimiter,
    } as typeof rateLimiter;
    const client = createClient();

    client.destroy();

    expect(destroyCache).not.toHaveBeenCalled();
    expect(resetRateLimiter).not.toHaveBeenCalled();
  });

  it("reuses cached card details for equivalent name casing and whitespace", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: " Lightning Bolt " });
    await client.getCard({ identifier: "lightning bolt" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("uses fuzzy card lookup by default", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: "Lightning Bolt" });

    const url = new URL(fetchMock.mock.calls[0][0].toString());
    expect(url.pathname).toBe("/cards/named");
    expect(url.searchParams.get("fuzzy")).toBe("Lightning Bolt");
    expect(url.searchParams.has("exact")).toBe(false);
  });

  it("uses exact card lookup when requested", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: "Lightning Bolt", match: "exact" });

    const url = new URL(fetchMock.mock.calls[0][0].toString());
    expect(url.pathname).toBe("/cards/named");
    expect(url.searchParams.get("exact")).toBe("Lightning Bolt");
    expect(url.searchParams.has("fuzzy")).toBe(false);
  });

  it("uses named lookup for split-card names containing slashes", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: "Fire // Ice", match: "exact" });

    const url = new URL(fetchMock.mock.calls[0][0].toString());
    expect(url.pathname).toBe("/cards/named");
    expect(url.searchParams.get("exact")).toBe("Fire // Ice");
  });

  it("prices each specified printing and never substitutes a named card after a printing miss", async () => {
    expectLog("error", "Scryfall API error", { operation: "scryfall_request" });
    fetchMock.mockImplementation(async (url: string) => {
      const [, , set, number] = new URL(url).pathname.split("/");
      if (set === "zzz") return Response.json({ object: "error", code: "not_found", details: "Missing printing" }, { status: 404 });
      return Response.json({ ...createCard(), name: "Lightning Bolt", set, collector_number: number,
        prices: { usd: set === "lea" ? "630.00" : "0.83" } });
    });
    const tool = new AnalyzeDeckCompositionTool(createClient());
    const result = await tool.execute({
      deck_list: "2 Lightning Bolt (LEA) 161\n1 Lightning Bolt (M11) 149\n1 Lightning Bolt (ZZZ) 999",
    });
    const paths = fetchMock.mock.calls.map(([url]) => new URL(url).pathname).sort();
    expect(paths).toEqual(["/cards/lea/161", "/cards/m11/149", "/cards/zzz/999"]);
    const text = result.content[0].text;
    expect(text).toContain("Analyzed Cards: 3 of 4");
    expect(text).toMatch(/2x Lightning Bolt: \$630\.00 each.*LEA #161.*retrieved/);
    expect(text).toMatch(/1x Lightning Bolt: \$0\.83 each.*M11 #149.*retrieved/);
    expect(text).toContain("Lightning Bolt (ZZZ) 999");
    expect(text).toContain("Recommendations omitted");
  });

  it("uses set and collector lookup for current long set codes", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: "plg25/1", match: "exact" });

    const url = new URL(fetchMock.mock.calls[0][0].toString());
    expect(url.pathname).toBe("/cards/plg25/1");
    expect(url.searchParams.has("exact")).toBe(false);
  });

  it("keeps the timeout active while the response body is being consumed", async () => {
    expectLog("error", "Network error during Scryfall request", { operation: "scryfall_request" });
    vi.useFakeTimers();
    const previousTimeout = process.env.SCRYFALL_TIMEOUT_MS;
    process.env.SCRYFALL_TIMEOUT_MS = "1000";
    try {
      let requestSignal: AbortSignal | undefined;
      fetchMock.mockImplementation((_url, init?: RequestInit) => {
        requestSignal = init?.signal ?? undefined;
        return Promise.resolve({
          status: 200,
          ok: true,
          headers: new Headers(),
          json: vi.fn(() => new Promise((_resolve, reject) => {
            requestSignal?.addEventListener("abort", () => {
              const error = new Error("Body read aborted");
              error.name = "AbortError";
              reject(error);
            }, { once: true });
          })),
        });
      });

      const client = createClient();
      const request = client.searchCards({ query: "type:creature", limit: 1 }).catch((error) => error);

      await vi.advanceTimersByTimeAsync(1_000);

      expect(requestSignal?.aborted).toBe(true);
      await expect(request).resolves.toMatchObject({ apiCode: "timeout" });
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.SCRYFALL_TIMEOUT_MS;
      } else {
        process.env.SCRYFALL_TIMEOUT_MS = previousTimeout;
      }
      vi.useRealTimers();
    }
  });

  it("does not reuse cached card details across exact and fuzzy lookup modes", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await client.getCard({ identifier: "Lightning Bolt", match: "exact" });
    await client.getCard({ identifier: "Lightning Bolt" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new URL(fetchMock.mock.calls[0][0].toString()).searchParams.has("exact")).toBe(true);
    expect(new URL(fetchMock.mock.calls[1][0].toString()).searchParams.has("fuzzy")).toBe(true);
  });

  it("coalesces concurrent equivalent card lookups", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await Promise.all([
      client.getCard({ identifier: "Lightning Bolt" }),
      client.getCard({ identifier: " lightning bolt " }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps in-flight exact and fuzzy card lookups distinct", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(createCard()),
    });

    const client = createClient();

    await Promise.all([
      client.getCard({ identifier: "Lightning Bolt", match: "exact" }),
      client.getCard({ identifier: "Lightning Bolt" }),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns successful empty text, widget and synergy searches for first-page not_found", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url).pathname === "/cards/named") return Response.json(createCard());
      return Response.json({ object: "error", code: "not_found", details: "No matches" }, { status: 404 });
    });
    const client = createClient();
    const args = { query: "t:creature" };
    const text = await new SearchCardsTool(client).execute(args);
    expect(text.isError).toBeUndefined();
    expect(text.content[0].text).toContain("No cards found");
    const json = await new SearchCardsTool(client).execute({ ...args, format: "json" });
    expect(JSON.parse(json.content[0].text)).toMatchObject({ total_cards: 0, has_more: false, cards: [] });
    const widget = await new ShowCardSearchTool(client).execute(args);
    expect(widget.structuredContent).toMatchObject({ totalCards: 0, hasMore: false, cards: [] });
    const synergy = await new FindSynergisticCardsTool(client).execute({ focus_card: "Card 1" });
    expect(synergy.content[0].text).toContain("No synergistic cards found");
    expect(synergy.content[0].text).not.toContain("partial");
  });

  it("preserves a not_found error from a later upstream search page", async () => {
    expectLog("error", "Scryfall API error", { operation: "scryfall_request" });
    fetchMock.mockResolvedValue(Response.json({ code: "not_found" }, { status: 404 }));
    await expect(createClient().searchCards({ query: "t:creature", page: 2, limit: 175 }))
      .rejects.toMatchObject({ status: 404, apiCode: "not_found" });
  });

  it.each([
    [404, "other_error"],
    [422, "invalid_query"],
  ])("resets transient failure state after expected HTTP %s responses", async (status, code) => {
    expectLog("error", "Scryfall API error", { operation: "scryfall_request" });
    fetchMock.mockResolvedValue({
      status,
      ok: false,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue({
        object: "error",
        code,
        details: "User-correctable request error",
      }),
    });

    const client = createClient();

    await expect(client.searchCards({ query: "type:creature", limit: 1 })).rejects.toThrow(
      "User-correctable request error"
    );
    expect(rateLimiter.recordError).not.toHaveBeenCalled();
    expect(rateLimiter.recordSuccess).toHaveBeenCalledTimes(1);
    expect(rateLimiter.handleRateLimitResponse).not.toHaveBeenCalled();
  });

  it("clears accumulated circuit backoff after a reachable 4xx recovery probe", async () => {
    vi.useFakeTimers();
    const realRateLimiter = new RateLimiter(1, 3, 2, 5);
    realRateLimiter.recordError(500);
    realRateLimiter.recordError(500);
    realRateLimiter.recordError(500);
    await vi.advanceTimersByTimeAsync(5);

    fetchMock.mockResolvedValue({
      status: 404,
      ok: false,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue({
        object: "error",
        code: "not_found",
        details: "Recovery probe reached Scryfall",
      }),
    });
    const client = new ScryfallClient(realRateLimiter, cache);

    try {
      const request = expect(
        client.searchCards({ query: "name:missing", limit: 1 })
      ).resolves.toMatchObject({ data: [], total_cards: 0, has_more: false });
      await vi.advanceTimersByTimeAsync(5);
      await request;
      expect(realRateLimiter.getStatus()).toMatchObject({
        consecutiveErrors: 0,
        currentBackoffDelay: 0,
      });
    } finally {
      realRateLimiter.reset();
      vi.useRealTimers();
    }
  });

  it.each([
    [429, "rate_limited"],
    [500, "server_error"],
  ])("counts transient HTTP %s responses as service failures", async (status, code) => {
    expectLog(status === 429 ? "warn" : "error", status === 429 ? "Rate limit exceeded" : "Scryfall API error", { operation: "scryfall_request" });
    fetchMock.mockResolvedValue({
      status,
      ok: false,
      headers: new Headers(status === 429 ? { "retry-after": "1" } : undefined),
      json: vi.fn().mockResolvedValue({
        object: "error",
        code,
        details: "Transient Scryfall failure",
      }),
    });

    const client = createClient();

    await expect(client.searchCards({ query: "type:creature", limit: 1 })).rejects.toThrow();
    expect(rateLimiter.recordError).toHaveBeenCalledWith(status);
    if (status === 429) {
      expect(rateLimiter.handleRateLimitResponse).toHaveBeenCalledWith("1");
    }
  });

  it("counts network failures as transient failures", async () => {
    expectLog("error", "Network error during Scryfall request", { operation: "scryfall_request" });
    fetchMock.mockRejectedValue(new Error("socket closed"));

    const client = createClient();

    await expect(client.searchCards({ query: "type:creature", limit: 1 })).rejects.toThrow(
      "Network error: socket closed"
    );
    expect(rateLimiter.recordError).toHaveBeenCalledWith();
  });
});
