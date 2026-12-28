import { expectLog } from "./helpers/expected-logs.js";
import { access } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardDatabaseResource } from "../src/resources/card-database.js";
import { CacheService } from "../src/services/cache-service.js";
import { withRequestSignal } from "../src/services/request-context.js";
import { BulkDataInfo, ScryfallCard } from "../src/types/scryfall-api.js";

function createMockCard(overrides: Partial<ScryfallCard> = {}): ScryfallCard {
  return {
    object: "card",
    id: "card-id",
    oracle_id: "oracle-id",
    name: "Lightning Bolt",
    lang: "en",
    released_at: "2026-04-19",
    uri: "https://api.scryfall.com/cards/card-id",
    scryfall_uri: "https://scryfall.com/card/lea/161/lightning-bolt",
    layout: "normal",
    highres_image: true,
    image_status: "highres_scan",
    mana_cost: "{R}",
    cmc: 1,
    type_line: "Instant",
    oracle_text: "Lightning Bolt deals 3 damage to any target.",
    colors: ["R"],
    color_identity: ["R"],
    keywords: [],
    legalities: {
      standard: "not_legal",
      future: "not_legal",
      historic: "legal",
      timeless: "legal",
      gladiator: "legal",
      pioneer: "legal",
      explorer: "legal",
      modern: "legal",
      legacy: "legal",
      pauper: "legal",
      vintage: "legal",
      penny: "legal",
      commander: "legal",
      oathbreaker: "legal",
      standardbrawl: "not_legal",
      brawl: "not_legal",
      historicbrawl: "legal",
      alchemy: "not_legal",
      paupercommander: "legal",
      duel: "legal",
      oldschool: "not_legal",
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
    set: "lea",
    set_name: "Limited Edition Alpha",
    set_type: "core",
    set_uri: "https://api.scryfall.com/sets/lea",
    set_search_uri: "https://api.scryfall.com/cards/search?order=set&q=e%3Alea&unique=prints",
    scryfall_set_uri: "https://scryfall.com/sets/lea",
    rulings_uri: "https://api.scryfall.com/cards/card-id/rulings",
    prints_search_uri: "https://api.scryfall.com/cards/search?order=released&q=oracleid%3Aoracle-id&unique=prints",
    collector_number: "161",
    digital: false,
    rarity: "common",
    border_color: "black",
    frame: "1993",
    full_art: false,
    textless: false,
    booster: true,
    story_spotlight: false,
    prices: {
      usd: "1.00",
      eur: "0.80",
      tix: "0.02",
    },
    related_uris: {
      edhrec: "https://edhrec.com/route/?cc=Lightning+Bolt",
    },
    purchase_uris: {
      tcgplayer: "https://www.tcgplayer.com/search/magic/product?q=Lightning+Bolt",
    },
    ...overrides,
  };
}

function createBulkInfo(updatedAt: string): BulkDataInfo {
  return {
    object: "bulk_data",
    id: "bulk-id",
    type: "oracle_cards",
    updated_at: updatedAt,
    uri: "https://api.scryfall.com/bulk-data/bulk-id",
    name: "Oracle Cards",
    description: "A JSON file containing one Scryfall card object for each Oracle ID on Scryfall.",
    size: 1024,
    download_uri: "https://data.scryfall.io/oracle-cards/oracle-cards-2026-04-19.json",
    content_type: "application/json",
    content_encoding: "gzip",
  };
}

describe("CardDatabaseResource", () => {
  let cache: CacheService;
  let resource: CardDatabaseResource;
  let getBulkDataInfo: ReturnType<typeof vi.fn>;
  let streamBulkData: ReturnType<typeof vi.fn>;
  let mockBulkInfo: BulkDataInfo;
  let mockCards: ScryfallCard[];

  beforeEach(() => {
    cache = new CacheService(60_000, 100, 250);
    mockBulkInfo = createBulkInfo("2026-04-19T00:00:00Z");
    mockCards = [createMockCard(), createMockCard({ id: "card-id-2", oracle_id: "oracle-id-2", name: "Counterspell" })];
    getBulkDataInfo = vi.fn().mockResolvedValue([mockBulkInfo]);
    streamBulkData = vi.fn().mockImplementation(async function* () {
      yield* mockCards;
    });

    resource = new CardDatabaseResource(
      {
        getBulkDataInfo,
        streamBulkData,
      } as never,
      cache
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    await resource.destroy();
    cache.destroy();
  });

  it("builds one serialized snapshot on cold read and caches the final string", async () => {
    const result = await resource.getData();

    expect(getBulkDataInfo).toHaveBeenCalledTimes(1);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
    expect(typeof result).toBe("string");

    const parsed = JSON.parse(result);
    expect(parsed.type).toBe("oracle_cards");
    expect(parsed.updated_at).toBe(mockBulkInfo.updated_at);
    expect(parsed.total_cards).toBe(mockCards.length);
    expect(parsed.data).toHaveLength(mockCards.length);

    const payloadKey = CacheService.createBulkKey("cards:serialized");
    expect(cache.get<string>(payloadKey)).toEqual(result);
  });

  it("returns the cached string directly on warm reads without wrapping it again", async () => {
    const first = await resource.getData();
    const second = await resource.getData();

    expect(streamBulkData).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);

    const secondParsed = JSON.parse(second);
    expect(secondParsed.total_cards).toBe(mockCards.length);
    expect(Array.isArray(secondParsed.data)).toBe(true);
  });

  it("keeps the complete small snapshot and does not fetch data for malformed page links", async () => {
    await expect(resource.getPage(resource.uri + "/bad/0")).rejects.toThrow(/page/i);
    expect(streamBulkData).not.toHaveBeenCalled();
    const first = await resource.getPage(resource.uri);
    expect(first).toBe(await resource.getData());
    expect(JSON.parse(first)).not.toHaveProperty("next_page");
  });

  it.each(["memory", "disk"])("pages the %s snapshot by byte size and preserves Unicode, quotes and order", async backing => {
    if (backing === "disk") {
      await resource.destroy();
      cache.destroy();
      cache = new CacheService(60_000, 100, 0.005);
      resource = new CardDatabaseResource({ getBulkDataInfo, streamBulkData } as never, cache);
      expectLog("warn", "Bulk snapshot exceeds in-memory cache limit");
    }
    mockCards = Array.from({ length: 17 }, (_, i) => createMockCard({
      id: "id-" + i, name: "雪 🧙 " + i, oracle_text: 'À"🧙\\\n'.repeat(9_000),
    }));
    const collected = [];
    let uri: string | undefined = resource.uri;
    let pageNumber = 0;
    let snapshotId: string | undefined;
    do {
      const text = await resource.getPage(uri);
      const page = JSON.parse(text);
      snapshotId ??= page.snapshot_id;
      expect(page.snapshot_id).toBe(snapshotId);
      expect(page.page).toBe(++pageNumber);
      expect(page.page_count).toBeGreaterThan(1);
      expect(page.page_count).toBeLessThanOrEqual(mockCards.length);
      expect(page.total_cards).toBe(mockCards.length);
      expect(page.has_more).toBe(page.page < page.page_count);
      expect(page.data.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify({ text }))).toBeLessThan(1_100_000);
      collected.push(...page.data);
      uri = page.next_page;
      if (page.has_more) expect(uri).toBe(resource.uri + "/" + snapshotId + "/" + (pageNumber + 1));
    } while (uri && pageNumber <= mockCards.length);
    expect(collected).toEqual(JSON.parse(await resource.getData()).data);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
    await expect(resource.getPage(resource.uri + "/" + snapshotId + "/999")).rejects.toThrow(/page/i);
  });

  it("refuses a previous page token after the snapshot changes, even if the timestamp is reused", async () => {
    mockCards = Array.from({ length: 260 }, (_, i) => createMockCard({ id: String(i) }));
    const first = JSON.parse(await resource.getPage(resource.uri));
    expect(first.data).toHaveLength(250);
    expect(first.total_cards).toBe(260);
    mockCards[259] = createMockCard({ id: "replacement" });
    await resource.forceRefresh();
    await expect(resource.getPage(first.next_page)).rejects.toThrow(/restart/i);
    const fresh = JSON.parse(await resource.getPage(resource.uri));
    expect(fresh.snapshot_id).not.toBe(first.snapshot_id);
    expect(JSON.parse(await resource.getPage(fresh.next_page)).data.at(-1).id).toBe("replacement");
    expect(streamBulkData).toHaveBeenCalledTimes(2);
  });

  it("does not send a single oversized card as an unbounded MCP message", async () => {
    mockCards = [createMockCard({ oracle_text: "a".repeat(600_000) })];
    await expect(resource.getPage(resource.uri)).rejects.toThrow(/card.*limit/i);
    expect(JSON.parse(await resource.getData()).data[0].oracle_text).toHaveLength(600_000);
  });

  it("refreshes when oracle_cards.updated_at changes", async () => {
    const original = await resource.getData();
    expect(JSON.parse(original).updated_at).toBe("2026-04-19T00:00:00Z");

    const refreshedBulkInfo = createBulkInfo("2026-04-20T00:00:00Z");
    getBulkDataInfo.mockResolvedValue([refreshedBulkInfo]);
    streamBulkData.mockImplementationOnce(async function* () {
      yield* mockCards;
    });
    (resource as unknown as { nextUpdateCheckAt: number }).nextUpdateCheckAt = 0;

    const refreshed = await resource.getData();

    expect(streamBulkData).toHaveBeenCalledTimes(2);
    expect(JSON.parse(refreshed).updated_at).toBe("2026-04-20T00:00:00Z");
  });

  it("serves stale cache when refresh fails after newer metadata is detected", async () => {
    expectLog("warn", "Serving stale bulk snapshot after refresh failure", { operation: "bulk_snapshot_refresh" });
    const originalPayload = await resource.getData();

    getBulkDataInfo.mockResolvedValue([createBulkInfo("2026-04-20T00:00:00Z")]);
    streamBulkData.mockImplementationOnce(async function* () {
      throw new Error("download failed");
    });
    (resource as unknown as { nextUpdateCheckAt: number }).nextUpdateCheckAt = 0;

    await expect(resource.getData()).resolves.toEqual(originalPayload);
    expect(streamBulkData).toHaveBeenCalledTimes(2);
  });

  it.each(["metadata", "download"])("keeps the previous memory snapshot after a daily %s failure", async failure => {
    vi.useFakeTimers();
    const original = await resource.getData();
    const newer = createBulkInfo("2026-04-20T00:00:00Z");
    getBulkDataInfo.mockResolvedValue([newer]);
    if (failure === "metadata") {
      expectLog("warn", "Failed to check for bulk data updates");
      getBulkDataInfo.mockRejectedValueOnce(new Error("metadata unavailable"));
    } else {
      expectLog("warn", "Serving stale bulk snapshot after refresh failure");
      streamBulkData.mockImplementationOnce(async function* () { throw new Error("download failed"); });
    }

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
    await expect(resource.getData()).resolves.toBe(original);
    await vi.advanceTimersByTimeAsync(299_999);
    await expect(resource.getData()).resolves.toBe(original);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(2);
    expect(streamBulkData).toHaveBeenCalledTimes(failure === "metadata" ? 1 : 2);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(await resource.getData()).updated_at).toBe(newer.updated_at);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(3);
  });

  it("does not immediately repeat a failed cold metadata request", async () => {
    vi.useFakeTimers();
    expectLog("warn", "Failed to check for bulk data updates");
    getBulkDataInfo.mockRejectedValueOnce(new Error("metadata unavailable"));
    await expect(resource.getData()).rejects.toThrow("metadata unavailable");
    await expect(resource.getData()).rejects.toThrow();
    expect(getBulkDataInfo).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(JSON.parse(await resource.getData()).total_cards).toBe(mockCards.length);
  });

  it.each(["memory", "disk"])("renews %s retention on successful revalidation but lets an unverified snapshot expire", async backing => {
    vi.useFakeTimers();
    if (backing === "disk") {
      await resource.destroy();
      cache.destroy();
      cache = new CacheService(60_000, 100, 0.001);
      resource = new CardDatabaseResource({ getBulkDataInfo, streamBulkData } as never, cache);
      expectLog("warn", "Bulk snapshot exceeds in-memory cache limit");
    }
    const day = 24 * 60 * 60 * 1000;
    const original = await resource.getData();
    const diskPath = (resource as unknown as { diskSnapshot?: { path: string } }).diskSnapshot?.path;
    vi.advanceTimersByTime(day + 1);
    await expect(resource.getData()).resolves.toBe(original);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
    getBulkDataInfo.mockRejectedValue(new Error("offline"));
    expectLog("warn", "Failed to check for bulk data updates");
    vi.advanceTimersByTime(day + 1);
    await expect(resource.getData()).resolves.toBe(original);
    expectLog("warn", "Failed to check for bulk data updates");
    vi.advanceTimersByTime(day);
    await expect(resource.getData()).rejects.toThrow("offline");
    expect(streamBulkData).toHaveBeenCalledTimes(1);
    if (diskPath) await expect(access(diskPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serves a new oversized disk snapshot after replacing a smaller memory snapshot", async () => {
    vi.useFakeTimers();
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.05);
    resource = new CardDatabaseResource({ getBulkDataInfo, streamBulkData } as never, cache);
    const original = await resource.getData();
    expect(resource.getLastBuildDiagnostics().cached).toBe(true);
    getBulkDataInfo.mockResolvedValue([createBulkInfo("2026-04-20T00:00:00Z")]);
    streamBulkData.mockImplementationOnce(async function* () {
      yield createMockCard({ oracle_text: "x".repeat(30_000) });
    });
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit");
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);
    const updated = await resource.getData();
    expect(updated).not.toBe(original);
    await expect(resource.getData()).resolves.toBe(updated);
    expect(streamBulkData).toHaveBeenCalledTimes(2);
  });

  it("retries a failed disk-backed refresh after five minutes instead of waiting a day", async () => {
    vi.useFakeTimers();
    expectLog("warn", "Serving stale disk bulk snapshot after refresh failure", { operation: "bulk_snapshot_refresh" });
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.001);
    resource = new CardDatabaseResource(
      { getBulkDataInfo, streamBulkData } as never,
      cache
    );

    const original = await resource.getData();
    const refreshedBulkInfo = createBulkInfo("2026-04-20T00:00:00Z");
    getBulkDataInfo.mockResolvedValue([refreshedBulkInfo]);
    streamBulkData.mockImplementationOnce(async function* () {
      throw new Error("download failed");
    });

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
    await expect(resource.getData()).resolves.toEqual(original);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(2);
    expect(streamBulkData).toHaveBeenCalledTimes(2);
    expect((resource.getMetadata() as { next_update_check: string }).next_update_check)
      .toBe(new Date(Date.now() + 5 * 60 * 1000).toISOString());

    await vi.advanceTimersByTimeAsync(4 * 60 * 1000);
    await expect(resource.getData()).resolves.toEqual(original);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(2);
    expect(streamBulkData).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60 * 1000);
    const refreshed = await resource.getData();
    expect(JSON.parse(refreshed).updated_at).toBe(refreshedBulkInfo.updated_at);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(3);
    expect(streamBulkData).toHaveBeenCalledTimes(3);
  });

  it("rechecks metadata after cancellation following a newer disk snapshot check", async () => {
    vi.useFakeTimers();
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.001);
    resource = new CardDatabaseResource(
      { getBulkDataInfo, streamBulkData } as never,
      cache
    );

    await resource.getData();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 + 1);
    const controller = new AbortController();
    const refreshedBulkInfo = createBulkInfo("2026-04-20T00:00:00Z");
    getBulkDataInfo.mockImplementationOnce(async () => {
      controller.abort();
      return [refreshedBulkInfo];
    });

    await expect(withRequestSignal(controller.signal, () => resource.getData()))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(getBulkDataInfo).toHaveBeenCalledTimes(2);
    expect(streamBulkData).toHaveBeenCalledTimes(1);

    getBulkDataInfo.mockResolvedValue([refreshedBulkInfo]);
    const refreshed = await resource.getData();
    expect(JSON.parse(refreshed).updated_at).toBe(refreshedBulkInfo.updated_at);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(3);
    expect(streamBulkData).toHaveBeenCalledTimes(2);
  });

  it("keeps a cold rebuild and subsequent reads usable when its first reader cancels", async () => {
    const controller = new AbortController();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    streamBulkData.mockImplementationOnce(async function* () {
      await gate;
      yield* mockCards;
    });

    const reads = Promise.allSettled([
      withRequestSignal(controller.signal, () => resource.getData()),
      resource.getData(),
    ]);
    try {
      await vi.waitFor(() => expect(streamBulkData).toHaveBeenCalledTimes(1));
      controller.abort();
    } finally {
      finish();
    }

    const [first, second] = await reads;
    expect(first).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
    const snapshot = await resource.getData();
    expect(second).toEqual({ status: "fulfilled", value: snapshot });
    expect(JSON.parse(snapshot).total_cards).toBe(mockCards.length);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(1);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent cold reads into one rebuild", async () => {
    let resolveStreamStart: (() => void) | undefined;
    streamBulkData.mockImplementationOnce(async function* () {
      await new Promise<void>((resolve) => {
        resolveStreamStart = resolve;
      });
      yield* mockCards;
    });

    const firstPromise = resource.getData();
    const secondPromise = resource.getData();

    await vi.waitFor(() => {
      expect(streamBulkData).toHaveBeenCalledTimes(1);
    });

    resolveStreamStart?.();

    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first).toEqual(second);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(1);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
  });

  it("serializes filtered streamed cards into the final payload shape", async () => {
    const payload = await resource.getData();
    const parsed = JSON.parse(payload);

    expect(resource.description).toContain("curated field projection");
    expect(parsed.updated_at).toBe(mockBulkInfo.updated_at);
    expect(parsed.total_cards).toBe(mockCards.length);
    expect(parsed.data[0].name).toBe("Lightning Bolt");
    expect(parsed.data[0].purchase_uris).toBeUndefined();
  });

  it("reports builder diagnostics after rebuilding and caching the serialized snapshot", async () => {
    await resource.getData();

    const diagnostics = (
      resource as unknown as {
        getLastBuildDiagnostics: () => {
          totalCards: number;
          retainedChunks: number;
          payloadBytes: number;
          cached: boolean;
          oversizeReason?: string;
        };
      }
    ).getLastBuildDiagnostics();

    expect(diagnostics.totalCards).toBe(mockCards.length);
    expect(diagnostics.retainedChunks).toBeLessThanOrEqual(mockCards.length);
    expect(diagnostics.payloadBytes).toBeGreaterThan(0);
    expect(diagnostics.cached).toBe(true);
    expect(diagnostics.oversizeReason).toBeUndefined();
  });

  it("reports oversized snapshots that cannot be retained in the in-memory cache", async () => {
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.0001);
    resource = new CardDatabaseResource(
      {
        getBulkDataInfo,
        streamBulkData,
      } as never,
      cache
    );
    const payload = await resource.getData();

    expect(JSON.parse(payload).total_cards).toBe(mockCards.length);
    expect(cache.get<string>(CacheService.createBulkKey("cards:serialized"))).toBeNull();

    const diagnostics = (
      resource as unknown as {
        getLastBuildDiagnostics: () => {
          totalCards: number;
          retainedChunks: number;
          payloadBytes: number;
          cached: boolean;
          oversizeReason?: string;
        };
      }
    ).getLastBuildDiagnostics();

    expect(diagnostics.totalCards).toBe(mockCards.length);
    expect(diagnostics.retainedChunks).toBe(0);
    expect(diagnostics.payloadBytes).toBeGreaterThan(cache.getStats().maxMemoryBytes);
    expect(diagnostics.cached).toBe(false);
    expect(diagnostics.oversizeReason).toContain("exceeds cache memory limit");
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", {
      operation: "bulk_snapshot_cache",
      payloadBytes: diagnostics.payloadBytes,
    });
  });

  it("serves oversized snapshots from disk on warm reads without rebuilding", async () => {
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.0001);
    resource = new CardDatabaseResource(
      {
        getBulkDataInfo,
        streamBulkData,
      } as never,
      cache
    );

    const first = await resource.getData();
    const second = await resource.getData();

    expect(second).toEqual(first);
    expect(streamBulkData).toHaveBeenCalledTimes(1);
    expect(cache.get<string>(CacheService.createBulkKey("cards:serialized"))).toBeNull();
  });

  it("removes oversized disk snapshots when destroyed", async () => {
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    cache.destroy();
    cache = new CacheService(60_000, 100, 0.0001);
    resource = new CardDatabaseResource(
      {
        getBulkDataInfo,
        streamBulkData,
      } as never,
      cache
    );

    await resource.getData();

    const snapshot = (resource as unknown as { diskSnapshot?: { path: string } }).diskSnapshot;
    expect(snapshot?.path).toBeTruthy();
    await expect(access(snapshot!.path)).resolves.toBeUndefined();

    await resource.destroy();

    await expect(access(snapshot!.path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps oversized disk snapshots isolated between resource instances", async () => {
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    expectLog("warn", "Bulk snapshot exceeds in-memory cache limit", { operation: "bulk_snapshot_cache" });
    const cacheA = new CacheService(60_000, 100, 0.0001);
    const cacheB = new CacheService(60_000, 100, 0.0001);
    const streamA = vi.fn().mockImplementation(async function* () {
      yield* mockCards;
    });
    const streamB = vi.fn().mockImplementation(async function* () {
      yield* mockCards;
    });
    const resourceA = new CardDatabaseResource(
      { getBulkDataInfo: vi.fn().mockResolvedValue([mockBulkInfo]), streamBulkData: streamA } as never,
      cacheA
    );
    const resourceB = new CardDatabaseResource(
      { getBulkDataInfo: vi.fn().mockResolvedValue([mockBulkInfo]), streamBulkData: streamB } as never,
      cacheB
    );

    try {
      await resourceA.getData();
      await resourceB.getData();
      const snapshotA = (resourceA as unknown as { diskSnapshot?: { path: string } }).diskSnapshot;
      const snapshotB = (resourceB as unknown as { diskSnapshot?: { path: string } }).diskSnapshot;

      expect(snapshotA?.path).toBeTruthy();
      expect(snapshotB?.path).toBeTruthy();
      expect(snapshotA?.path).not.toBe(snapshotB?.path);

      await resourceA.destroy();
      await expect(access(snapshotB!.path)).resolves.toBeUndefined();
      await resourceB.getData();
      expect(streamB).toHaveBeenCalledTimes(1);
    } finally {
      await resourceA.destroy();
      await resourceB.destroy();
      cacheA.destroy();
      cacheB.destroy();
    }
  });

  it("exposes bulk cache retention diagnostics in resource metadata", async () => {
    await resource.getData();

    const metadata = resource.getMetadata() as {
      last_build: {
        totalCards: number;
        payloadBytes: number;
        cached: boolean;
      };
      cache_ttl_remaining: number | null;
    };

    expect(metadata.last_build.totalCards).toBe(mockCards.length);
    expect(metadata.last_build.payloadBytes).toBeGreaterThan(0);
    expect(metadata.last_build.cached).toBe(true);
    expect(metadata.cache_ttl_remaining).toBeGreaterThan(0);
  });

  it("does not satisfy a forced refresh with an overlapping warm read", async () => {
    const original = await resource.getData();
    const newer = createBulkInfo("2026-04-20T00:00:00Z");
    getBulkDataInfo.mockResolvedValue([newer]);
    const lookup = cache.getWithStats.bind(cache);
    const cacheHit = new Promise<void>(resolve => {
      vi.spyOn(cache, "getWithStats").mockImplementationOnce(key => {
        const value = lookup(key);
        resolve();
        return value;
      });
    });

    const warm = resource.getData();
    await cacheHit;
    await resource.forceRefresh();
    expect(await warm).toBe(original);
    expect(streamBulkData).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await resource.getData()).updated_at).toBe(newer.updated_at);
  });

  it("forceRefresh clears the cached snapshot and rebuilds it", async () => {
    await resource.getData();

    await resource.forceRefresh();

    expect(streamBulkData).toHaveBeenCalledTimes(2);
    expect(getBulkDataInfo).toHaveBeenCalledTimes(2);
  });
});
