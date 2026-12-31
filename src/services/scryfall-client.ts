// HTTP client for Scryfall API
import { z } from "zod";
import {
  ScryfallCard,
  ScryfallSearchResponse,
  ScryfallSet,
  ScryfallError,
  BulkDataInfo,
  ScryfallListResponse,
} from "../types/scryfall-api.js";
import { REQUIRED_HEADERS, ScryfallAPIError, RateLimitError } from "../types/mcp-types.js";
import { RateLimiter } from "./rate-limiter.js";
import { CacheService } from "./cache-service.js";
import { mcpLogger } from "./logger.js";
import { generateRequestId } from "../types/mcp-errors.js";
import { EnvValidators } from "../utils/env-parser.js";
import { filterSets } from "../utils/set-filters.js";
import { iterateArrayStream, iterateCardLines, oracleArchive, type OracleArchive } from "./bulk-json-stream.js";
import { createSearchWindowCollector } from "./search-window.js";
import {
  CARD_ID, SET_NUMBER, isCardName, matchCollection, recordCardFetch, type CardCacheType, type CollectionResponse,
} from "./card-lookup.js";
import { currentRequestSignal, shareRequest, withRequestSignal, type SharedRequest } from "./request-context.js";

const rulingsPage = z.object({
  object: z.literal("list"),
  has_more: z.boolean(),
  data: z.array(z.object({
    object: z.literal("ruling"),
    source: z.enum(["wotc", "scryfall"]),
    published_at: z.iso.date(),
    comment: z.string().trim().min(1),
  })),
});

export interface CardLookupParams {
  identifier: string;
  set?: string;
  lang?: string;
  face?: "front" | "back";
  /**
   * Use exact for known deck-list names. Use fuzzy for discovery-oriented
   * user input. Cache and in-flight identity must include this mode.
   */
  match?: "fuzzy" | "exact";
}

interface SearchCardsParams {
  query: string;
  limit?: number;
  page?: number;
  include_extras?: boolean;
  order?: string;
  unique?: string;
  direction?: string;
  include_multilingual?: boolean;
  include_variations?: boolean;
  price_range?: {
    min?: number;
    max?: number;
    currency?: string;
  };
}

interface NormalizedSearchRequest {
  query: string;
  requestedPage: number;
  requestedLimit: number;
  include_extras?: boolean;
  order?: string;
  unique?: string;
  direction?: string;
  include_multilingual?: boolean;
  include_variations?: boolean;
}

export function canonicalCardCacheKey(params: CardLookupParams): string {
  const canonicalIdentifier = params.identifier.trim().toLowerCase();
  const set = params.set?.trim().toLowerCase();
  const lang = params.lang?.trim().toLowerCase();
  const match = params.match ?? "fuzzy";

  return CacheService.createCardKey(canonicalIdentifier, set, lang || "en", match);
}

function cardCacheKey(params: CardLookupParams, cacheType: CardCacheType): string {
  const key = canonicalCardCacheKey(params);
  return cacheType === "card_prices" ? CacheService.createPriceKey(key) : key;
}

const COLLECTION_LIMIT = 75;

/**
 * HTTP client for Scryfall API with rate limiting and caching
 */
export class ScryfallClient {
  private readonly baseUrl = "https://api.scryfall.com";
  private readonly searchApiPageSize = 175;
  private readonly inFlightRulings = new Map<string, SharedRequest<z.infer<typeof rulingsPage>>>();
  private readonly inFlightCardLookups = new Map<string, SharedRequest<ScryfallCard>>();
  private readonly inFlightCollections = new Map<string, SharedRequest<Map<string, ScryfallCard | null>>>();
  private readonly inFlightSearchPages = new Map<string, SharedRequest<ScryfallSearchResponse>>();
  private readonly inFlightSets = new Map<string, SharedRequest<ScryfallSet[]>>();
  private rateLimiter: RateLimiter;
  private cache: CacheService;
  private readonly ownsRateLimiter: boolean;
  private readonly ownsCache: boolean;
  private readonly timeoutMs = () =>
    EnvValidators.scryfallTimeoutMs(process.env.SCRYFALL_TIMEOUT_MS);

  constructor(
    rateLimiter?: RateLimiter,
    cache?: CacheService,
    private userAgent: string = EnvValidators.userAgent(process.env.SCRYFALL_USER_AGENT)
  ) {
    this.ownsRateLimiter = !rateLimiter;
    this.ownsCache = !cache;
    this.rateLimiter = rateLimiter || new RateLimiter();
    this.cache = cache || new CacheService();
  }

  /**
   * Makes a rate-limited HTTP request to Scryfall API with structured logging
   */
  private async makeRequest<T = unknown>(
    url: string,
    requestId?: string,
    notFoundResult?: T,
    options: { jsonBody?: string; skipDuringCooldown?: boolean } = {}
  ): Promise<T> {
    const signal = currentRequestSignal();
    signal?.throwIfAborted();
    const reqId = requestId || generateRequestId();
    const startTime = Date.now();

    mcpLogger.debug(
      { requestId: reqId, url, operation: "scryfall_request" },
      "Scryfall API request started"
    );
    return this.rateLimiter.execute(() => withRequestSignal(signal, async () => {
      // Check circuit breaker immediately before the request starts.
      this.assertCircuitClosed(url, reqId);

      try {
        const { response, data } = await this.fetchJsonResponse<T>(url, options.jsonBody);

        let result = data;
        if (response.status >= 400) {
          const code = data && typeof data === "object" && "code" in data ? data.code : undefined;
          if (response.status === 404 && code === "not_found" && notFoundResult !== undefined) {
            result = notFoundResult;
          } else {
            throw await this.buildHttpError(response, data, url, reqId);
          }
        }

        this.rateLimiter.recordSuccess();
        this.logRequestCompletion(url, reqId, response.status, startTime);

        return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ScryfallAPIError || error instanceof RateLimitError) {
          throw error;
        }

        throw this.buildNetworkError(error, url, reqId);
      }
    }), {
      minIntervalMs: this.getMinimumRequestIntervalMs(url),
      skipDuringCooldown: options.skipDuringCooldown,
      signal,
    });
  }

  private getMinimumRequestIntervalMs(url: string): number | undefined {
    const twoPerSecondPaths = new Set([
      "/cards/search",
      "/cards/named",
      "/cards/random",
      "/cards/collection",
    ]);

    try {
      const parsedUrl = new URL(url);
      return twoPerSecondPaths.has(parsedUrl.pathname) ? 500 : undefined;
    } catch {
      return undefined;
    }
  }

  private assertCircuitClosed(url: string, requestId: string): void {
    if (!this.rateLimiter.isCircuitOpen()) {
      return;
    }

    const error = new ScryfallAPIError(
      "Circuit breaker is open due to consecutive failures",
      503,
      "circuit_breaker_open"
    );
    mcpLogger.error(
      {
        requestId,
        url,
        error,
        operation: "scryfall_request",
      },
      "Circuit breaker is open"
    );
    throw error;
  }

  private async fetchJsonResponse<T>(url: string, jsonBody?: string): Promise<{ response: Response; data: T }> {
    return this.fetchWithTimeout(url, {
      ...REQUIRED_HEADERS,
      "User-Agent": this.userAgent,
      ...(jsonBody ? { "Content-Type": "application/json" } : {}),
    }, async (response) => {
      // Throttling is defined by status/headers, even for an empty or HTML body.
      if (response.status === 429) {
        try {
          await response.body?.cancel();
        } catch {
          // Body cleanup must not discard the upstream throttle instructions.
        }
        return { response, data: undefined as T };
      }
      try {
        return { response, data: await this.parseJsonResponse<T>(response) };
      } catch (error) {
        if (response.status < 400 || (error instanceof Error && error.name === 'AbortError')) {
          throw error;
        }
        return { response, data: undefined as T };
      }
    }, this.timeoutMs(), jsonBody);
  }

  private async fetchWithTimeout<T>(
    url: string,
    headers: Record<string, string>,
    consume: (response: Response) => Promise<T>,
    timeoutMs = this.timeoutMs(),
    jsonBody?: string
  ): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const callerSignal = currentRequestSignal();

    try {
      const response = await fetch(url, {
        headers,
        ...(jsonBody ? { method: "POST", body: jsonBody } : {}),
        signal: callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal,
      });
      return await consume(response);
    } finally {
      clearTimeout(timeout);
    }
  }

  private async parseJsonResponse<T>(response: Response): Promise<T> {
    try {
      return await response.json() as T;
    } catch (jsonError) {
      if (jsonError instanceof Error && jsonError.name === "AbortError") {
        throw jsonError;
      }

      const originalError = jsonError instanceof Error ? jsonError.message : "Unknown JSON error";

      throw new Error(
        `Failed to parse JSON response. Original error: ${originalError}.`
      );
    }
  }

  private async buildHttpError(
    response: Response,
    data: unknown,
    url: string,
    requestId: string
  ): Promise<ScryfallAPIError | RateLimitError> {
    if (this.shouldRecordHttpError(response.status)) {
      this.rateLimiter.recordError(response.status);
    } else {
      // A delivered non-transient response proves the upstream service is
      // reachable, even though the caller's request was unsuccessful.
      this.rateLimiter.recordSuccess();
    }

    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const retryAfterSeconds = this.rateLimiter.handleRateLimitResponse(retryAfter || undefined);
      const rateLimitError = new RateLimitError(
        "Rate limit exceeded",
        retryAfterSeconds
      );
      mcpLogger.warn(
        {
          requestId,
          url,
          status: response.status,
          retryAfter,
          operation: "scryfall_request",
        },
        "Rate limit exceeded"
      );
      return rateLimitError;
    }

    const error = (data && typeof data === 'object' ? data : {}) as Partial<ScryfallError>;
    const apiError = new ScryfallAPIError(
      error.details || `HTTP ${response.status}`,
      response.status,
      error.code,
      error.details
    );
    mcpLogger.error(
      {
        requestId,
        url,
        status: response.status,
        error: apiError,
        operation: "scryfall_request",
      },
      "Scryfall API error"
    );
    return apiError;
  }

  private shouldRecordHttpError(status: number): boolean {
    return status === 429 || status >= 500;
  }

  private buildNetworkError(error: unknown, url: string, requestId: string): ScryfallAPIError {
    this.rateLimiter.recordError();
    const isAbort = error instanceof Error && error.name === "AbortError";
    const networkError = new ScryfallAPIError(
      `Network error: ${error instanceof Error ? error.message : "Unknown error"}`,
      0,
      isAbort ? "timeout" : "network_error"
    );
    mcpLogger.error(
      {
        requestId,
        url,
        error: networkError,
        originalError: error instanceof Error ? error.message : String(error),
        operation: "scryfall_request",
      },
      "Network error during Scryfall request"
    );
    return networkError;
  }

  private logRequestCompletion(
    url: string,
    requestId: string,
    status: number,
    startTime: number
  ): void {
    const duration = Date.now() - startTime;
    mcpLogger.debug(
      {
        requestId,
        url,
        status,
        duration,
        operation: "scryfall_request",
      },
      "Scryfall API request completed"
    );
  }

  /**
   * Searches for cards using Scryfall search syntax
   */
  async searchCards(
    params: SearchCardsParams,
    requestId?: string
  ): Promise<ScryfallSearchResponse> {
    currentRequestSignal()?.throwIfAborted();
    const reqId = requestId || generateRequestId();
    const searchRequest = this.normalizeSearchRequest(params);

    mcpLogger.debug(
      {
        requestId: reqId,
        operation: "search_cards",
        query: searchRequest.query,
        page: searchRequest.requestedPage,
        limit: searchRequest.requestedLimit,
      },
      "Card search started"
    );

    const requestedOffset = (searchRequest.requestedPage - 1) * searchRequest.requestedLimit;
    const startingApiPage = Math.floor(requestedOffset / this.searchApiPageSize) + 1;
    const relativeOffset = requestedOffset - ((startingApiPage - 1) * this.searchApiPageSize);

    const firstPage = await this.fetchSearchPage(searchRequest, startingApiPage, reqId);
    const totalCards = firstPage.total_cards ?? firstPage.data.length;
    const requiredCount = Math.max(0, Math.min(searchRequest.requestedLimit, totalCards - requestedOffset));
    let fetchedCards = firstPage.data.length;
    const collector = createSearchWindowCollector<ScryfallCard>(relativeOffset, requiredCount);
    collector.addPage(firstPage);
    let currentPage = firstPage;
    let nextApiPage = startingApiPage + 1;

    while (
      !collector.isComplete() &&
      fetchedCards < relativeOffset + requiredCount &&
      currentPage.has_more
    ) {
      currentPage = await this.fetchSearchPage(searchRequest, nextApiPage, reqId);
      collector.addPage(currentPage);
      fetchedCards += currentPage.data.length;
      nextApiPage++;
    }

    const window = collector.finish();
    const data: ScryfallSearchResponse = {
      object: firstPage.object,
      total_cards: totalCards,
      has_more: requestedOffset + window.data.length < totalCards,
      data: window.data,
      warnings: window.warnings,
    };

    mcpLogger.debug(
      { requestId: reqId, operation: "search_cards", resultCount: data.data?.length },
      "Card search completed"
    );

    return data;
  }

  private normalizeSearchRequest(params: SearchCardsParams): NormalizedSearchRequest {
    const queryParts: string[] = [];
    if (params.price_range) {
      const currency = params.price_range.currency || "usd";
      if (params.price_range.min !== undefined) {
        queryParts.push(`${currency}>=${params.price_range.min}`);
      }
      if (params.price_range.max !== undefined) {
        queryParts.push(`${currency}<=${params.price_range.max}`);
      }
    }

    return {
      query: queryParts.length > 0 ? `(${params.query}) ${queryParts.join(" ")}` : params.query,
      requestedPage: params.page || 1,
      requestedLimit: params.limit || 20,
      include_extras: params.include_extras,
      order: params.order,
      unique: params.unique,
      direction: params.direction,
      include_multilingual: params.include_multilingual,
      include_variations: params.include_variations,
    };
  }

  private async fetchSearchPage(
    params: NormalizedSearchRequest,
    apiPage: number,
    requestId: string
  ): Promise<ScryfallSearchResponse> {
    currentRequestSignal()?.throwIfAborted();
    const url = new URL(`${this.baseUrl}/cards/search`);
    url.searchParams.set("q", params.query);

    if (apiPage > 1) {
      url.searchParams.set("page", apiPage.toString());
    }
    if (params.include_extras) {
      url.searchParams.set("include_extras", "true");
    }
    if (params.include_multilingual) {
      url.searchParams.set("include_multilingual", "true");
    }
    if (params.include_variations) {
      url.searchParams.set("include_variations", "true");
    }
    if (params.order) {
      url.searchParams.set("order", params.order);
    }
    if (params.unique && params.unique !== "cards") {
      url.searchParams.set("unique", params.unique);
    }
    if (params.direction && params.direction !== "auto") {
      url.searchParams.set("dir", params.direction);
    }

    // Different logical limits and offsets can consume the same 175-card
    // page. Only the final upstream URL identifies the data stored here.
    const cacheKey = CacheService.createSearchPageKey(url);
    const cached = this.cache.getWithStats<ScryfallSearchResponse>(cacheKey);
    if (cached) return cached;
    return shareRequest(this.inFlightSearchPages, cacheKey, async () => {
      // A first-page search miss is a valid list. Later pages can be unavailable.
      const emptyPage: ScryfallSearchResponse | undefined = apiPage === 1
        ? { object: "list", data: [], total_cards: 0, has_more: false }
        : undefined;
      const page = await this.makeRequest<ScryfallSearchResponse>(url.href, requestId, emptyPage);
      currentRequestSignal()?.throwIfAborted();
      for (const card of page.data) recordCardFetch(card);
      this.cache.setWithType(cacheKey, page, "card_search");
      return page;
    });
  }

  /**
   * Gets a card by name, set code+number, or Scryfall ID
   */
  async getCard(params: CardLookupParams, cacheType: CardCacheType = 'card_details'): Promise<ScryfallCard> {
    currentRequestSignal()?.throwIfAborted();
    const normalizedParams = this.normalizeCardLookupParams(params);
    const cacheKey = cardCacheKey(normalizedParams, cacheType);

    // Check cache first
    const cached = this.cache.getWithStats<ScryfallCard>(cacheKey);
    if (cached) {
      return cached;
    }

    return shareRequest(this.inFlightCardLookups, cacheKey, () => this.fetchCard(normalizedParams)
      .then((data) => {
        recordCardFetch(data);
        this.cache.setWithType(cacheKey, data, cacheType);
        return data;
      }));
  }

  /** One optional page for the resolved printing. Never follow response-provided URLs. */
  async getRulings(id: string) {
    currentRequestSignal()?.throwIfAborted();
    if (!CARD_ID.test(id)) throw new ScryfallAPIError("Invalid printing ID for rulings", 422);
    const url = this.baseUrl + "/cards/" + id.toLowerCase() + "/rulings";
    const cached = this.cache.getWithStats<z.infer<typeof rulingsPage>>(url);
    const page = cached ?? await shareRequest(this.inFlightRulings, url, async () => {
      const response = await this.makeRequest(url, undefined, undefined, { skipDuringCooldown: true });
      const parsed = rulingsPage.safeParse(response);
      if (!parsed.success) throw new ScryfallAPIError("Invalid rulings response", 502);
      this.cache.setWithType(url, parsed.data, "card_details");
      return parsed.data;
    });
    const entries = page.data.filter(row => row.source === "wotc");
    return { entries, url, has_more: page.has_more };
  }

  /** Yield cache hits first so a later throttle can preserve partial deck results. */
  async *getCardCollections(identifiers: string[], cacheType: CardCacheType) {
    const cached = new Map<string, ScryfallCard | null>();
    const pending = new Map<string, string[]>();
    for (const name of identifiers) {
      if (!isCardName(name)) continue;
      const key = cardCacheKey({ identifier: name, match: "exact" }, cacheType);
      const hit = this.cache.getWithStats<ScryfallCard>(key);
      if (hit) {
        cached.set(name, hit);
      } else {
        const normalized = name.trim().toLowerCase();
        const aliases = pending.get(normalized) ?? [];
        aliases.push(name);
        pending.set(normalized, aliases);
      }
    }
    if (cached.size) yield cached;
    const keys = [...pending.keys()].sort();
    for (let offset = 0; offset < keys.length; offset += COLLECTION_LIMIT) {
      currentRequestSignal()?.throwIfAborted();
      const group = keys.slice(offset, offset + COLLECTION_LIMIT);
      const requestKey = JSON.stringify([cacheType, group]);
      const found = await shareRequest(this.inFlightCollections, requestKey, async () => {
        const names = group.map(key => pending.get(key)![0].trim());
        const body = JSON.stringify({ identifiers: names.map(name => ({ name })) });
        const response = await this.makeRequest<CollectionResponse>(
          this.baseUrl + "/cards/collection", undefined, undefined, { jsonBody: body });
        currentRequestSignal()?.throwIfAborted();
        if (!Array.isArray(response?.data) || (response.not_found !== undefined && !Array.isArray(response.not_found))) {
          throw new ScryfallAPIError("Invalid Scryfall collection response", 502);
        }
        const matches = matchCollection(names, response);
        for (const [identifier, card] of matches) {
          if (!card) continue;
          recordCardFetch(card);
          this.cache.setWithType(cardCacheKey({ identifier, match: "exact" }, cacheType), card, cacheType);
        }
        return matches;
      });
      const page = new Map<string, ScryfallCard | null>();
      for (const [key, card] of found) {
        for (const name of pending.get(key)!) page.set(name, card);
      }
      yield page;
    }
  }

  private normalizeCardLookupParams(params: CardLookupParams): CardLookupParams {
    return {
      ...params,
      identifier: params.identifier.trim(),
      set: params.set?.trim().toLowerCase(),
      lang: params.lang?.trim().toLowerCase() || "en",
      match: params.match ?? "fuzzy",
    };
  }

  private async fetchCard(params: CardLookupParams): Promise<ScryfallCard> {
    let url: URL;

    // Check if identifier is a UUID (Scryfall ID)
    if (CARD_ID.test(params.identifier)) {
      url = new URL(`${this.baseUrl}/cards/${params.identifier}`);
    }
    // Check if identifier is set code + collector number
    else if (SET_NUMBER.test(params.identifier)) {
      const [setCode, collectorNumber] = params.identifier.split("/");
      const languagePath = params.lang && params.lang !== 'en' ? `/${encodeURIComponent(params.lang)}` : '';
      url = new URL(`${this.baseUrl}/cards/${setCode}/${encodeURIComponent(collectorNumber)}${languagePath}`);
      return this.makeRequest<ScryfallCard>(url.toString());
    }
    // Otherwise treat as card name
    else {
      url = new URL(`${this.baseUrl}/cards/named`);
      url.searchParams.set(params.match === "exact" ? "exact" : "fuzzy", params.identifier);
      if (params.set) {
        url.searchParams.set("set", params.set);
      }
    }

    const card = await this.makeRequest<ScryfallCard>(url.toString());
    if (params.lang && params.lang !== 'en' && card.lang !== params.lang) {
      const localizedUrl = `${this.baseUrl}/cards/${encodeURIComponent(card.set)}/${encodeURIComponent(card.collector_number)}/${encodeURIComponent(params.lang)}`;
      return this.makeRequest<ScryfallCard>(localizedUrl);
    }

    return card;
  }

  /**
   * Gets a random card with optional filters
   */
  async getRandomCard(query?: string): Promise<ScryfallCard> {
    const url = new URL(`${this.baseUrl}/cards/random`);
    if (query) {
      url.searchParams.set("q", query);
    }

    // Don't cache random cards as they should be different each time
    return this.makeRequest<ScryfallCard>(url.toString());
  }

  /**
   * Gets all Magic sets
   */
  async getSets(params?: {
    query?: string;
    type?: string;
    released_after?: string;
    released_before?: string;
    digital?: boolean;
  }, options: { forceRefresh?: boolean } = {}): Promise<ScryfallSet[]> {
    currentRequestSignal()?.throwIfAborted();
    const rawSetsKey = CacheService.createSetKey();

    const cachedRaw = options.forceRefresh
      ? null
      : this.cache.getWithStats<{ data: ScryfallSet[] } | ScryfallSet[]>(rawSetsKey);
    const cachedSets = cachedRaw
      ? Array.isArray(cachedRaw) ? cachedRaw : cachedRaw.data
      : undefined;
    const allSets = cachedSets ?? await shareRequest(this.inFlightSets, rawSetsKey, async () => {
      const response = await this.makeRequest<ScryfallListResponse<ScryfallSet>>(`${this.baseUrl}/sets`);
      this.cache.invalidateSetFilters();
      this.cache.setWithType(rawSetsKey, { data: response.data }, "set_data");
      return response.data;
    });

    if (Array.isArray(cachedRaw)) {
      this.cache.invalidateSetFilters();
      this.cache.setWithType(rawSetsKey, { data: allSets }, "set_data");
    }

    const filters = params ?? {};
    if (Object.values(filters).every((value) => value === undefined)) {
      return allSets;
    }

    const filteredKey = CacheService.createSetFilterKey(filters);
    const cachedFiltered = this.cache.getWithStats<ScryfallSet[]>(filteredKey);
    if (cachedFiltered) {
      return cachedFiltered;
    }

    const filteredSets = filterSets(allSets, filters);
    this.cache.setWithType(filteredKey, filteredSets, "set_data");
    return filteredSets;
  }

  /**
   * Gets bulk card data information
   */
  async getBulkDataInfo(): Promise<BulkDataInfo[]> {
    currentRequestSignal()?.throwIfAborted();
    const cacheKey = CacheService.createBulkKey("info");

    // Check cache first
    const cached = this.cache.getWithStats<{ data: BulkDataInfo[] }>(cacheKey);
    if (cached) {
      return cached.data;
    }

    const url = `${this.baseUrl}/bulk-data`;
    const data = await this.makeRequest<ScryfallListResponse<BulkDataInfo>>(url);

    // An incomplete listing must not defeat the resource's refresh retry window.
    if (oracleArchive(data.data)) this.cache.setWithType(cacheKey, data, "bulk_data");

    return data.data;
  }

  /**
   * Downloads bulk card data (doesn't count against rate limits)
   */
  async downloadBulkData(downloadUri: string): Promise<ScryfallCard[]> {
    const cards: ScryfallCard[] = [];
    for await (const card of this.streamBulkData(downloadUri)) cards.push(card);
    return cards;
  }

  /**
   * Streams bulk card data (doesn't count against rate limits)
   */
  async *streamBulkData(downloadUri: string, format?: OracleArchive['format']): AsyncGenerator<ScryfallCard> {
    const controller = new AbortController();
    const callerSignal = currentRequestSignal();
    callerSignal?.throwIfAborted();
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    let timeout: NodeJS.Timeout | undefined;
    const armIdleTimeout = () => {
      if (timeout) {
        clearTimeout(timeout);
      }
      timeout = setTimeout(() => controller.abort(), this.timeoutMs() * 2);
    };

    try {
      armIdleTimeout();
      const response = await fetch(downloadUri, {
        headers: { "User-Agent": this.userAgent },
        signal,
      });

      if (response.status >= 400 || !response.body) {
        throw new ScryfallAPIError(
          `Failed to download bulk data: HTTP ${response.status}`,
          response.status
        );
      }

      const jsonl = format ? format === 'jsonl.gz' : new URL(downloadUri).pathname.endsWith('.jsonl.gz');
      const cards = jsonl
        ? iterateCardLines(response.body)
        : iterateArrayStream<ScryfallCard>(response.body);
      for await (const card of cards) {
        signal.throwIfAborted();
        if (timeout) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        yield card;
        armIdleTimeout();
      }
    } catch (error) {
      callerSignal?.throwIfAborted();
      if (error instanceof ScryfallAPIError) {
        throw error;
      }

      throw new ScryfallAPIError(
        `Bulk data download error: ${error instanceof Error ? error.message : "Unknown error"}`,
        0,
        (error instanceof Error && error.name === 'AbortError') ? "timeout" : "bulk_download_error"
      );
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
      controller.abort();
    }
  }

  /**
   * Clears all cached data
   */
  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Resets rate limiter state
   */
  resetRateLimiter(): void {
    this.rateLimiter.reset();
  }

  /**
   * Cleanup resources
   */
  destroy(): void {
    this.inFlightRulings.clear();
    this.inFlightCardLookups.clear();
    this.inFlightCollections.clear();
    this.inFlightSearchPages.clear();
    this.inFlightSets.clear();

    if (this.ownsCache) {
      this.cache.destroy();
    }

    if (this.ownsRateLimiter) {
      this.rateLimiter.reset();
    }
  }
}
