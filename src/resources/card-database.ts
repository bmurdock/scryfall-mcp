import { randomUUID } from 'node:crypto';
import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScryfallClient } from '../services/scryfall-client.js';
import { CacheService } from '../services/cache-service.js';
import { BulkDataInfo, ScryfallCard } from '../types/scryfall-api.js';
import { ScryfallAPIError } from '../types/mcp-types.js';
import { mcpLogger } from '../services/logger.js';
import { currentRequestSignal, shareRequest, withRequestSignal, type SharedRequest } from '../services/request-context.js';
import {
  BULK_URI, expiredPage, indexCard, parseBulkPage, readBulkPage, readFullSnapshot,
  type BulkIndex, type BulkSnapshot,
} from './bulk-pages.js';

type BulkBuildDiagnostics = {
  totalCards: number;
  retainedChunks: number;
  payloadBytes: number;
  cached: boolean;
  oversizeReason?: string;
};

const BULK_PAYLOAD_KEY = CacheService.createBulkKey('cards:serialized');
const BULK_METADATA_KEY = CacheService.createBulkKey('cards:metadata');

type SerializedSnapshotFile = {
  path: string;
  index: BulkIndex;
  payloadBytes: number;
};

export type BulkCardProjection = Pick<ScryfallCard, 'object' | 'id' | 'name'> &
  Partial<Omit<ScryfallCard, 'object' | 'id' | 'name'>>;

/**
 * MCP Resource for accessing bulk card database
 */
export class CardDatabaseResource {
  readonly uri = BULK_URI;
  readonly uriTemplate = BULK_URI + '/{snapshot}/{page}';
  readonly name = 'Card Database';
  readonly description = 'Daily Scryfall Oracle card snapshot with a curated field projection. Follow next_page while has_more is true. Restart at card-database://bulk if the snapshot changes.';
  readonly mimeType = 'application/json';

  private lastUpdateCheck = 0;
  private nextUpdateCheckAt = 0;
  private readonly updateCheckInterval = 24 * 60 * 60 * 1000; // 24 hours
  // Keep one extra daily interval for failed refreshes, subject to cache capacity.
  private readonly snapshotRetention = 2 * this.updateCheckInterval;
  private readonly refreshFailureRetryInterval = 5 * 60 * 1000; // 5 minutes
  private refreshFailure?: Error;
  private readonly snapshotReads = new Map<string, SharedRequest<BulkSnapshot>>();
  private activeRead?: Promise<BulkSnapshot>;
  private readonly lifecycle = new AbortController();
  private diskSnapshot?: BulkIndex & { path: string; expiresAt: number };
  private readonly diskCacheDir = join(tmpdir(), 'scryfall-mcp');
  private readonly diskSnapshotOwner = `${process.pid}-${randomUUID()}`;
  private lastBuildDiagnostics: BulkBuildDiagnostics = {
    totalCards: 0,
    retainedChunks: 0,
    payloadBytes: 0,
    cached: false,
  };

  constructor(
    private readonly scryfallClient: ScryfallClient,
    private readonly cache: CacheService
  ) {}

  /** In-process users can still consume the complete serialized projection. */
  async getData(): Promise<string> {
    return this.withSnapshot(readFullSnapshot);
  }

  /** MCP clients always receive a bounded page, including on the root URI. */
  async getPage(uri: string): Promise<string> {
    const request = parseBulkPage(uri);
    if (request.snapshotId) {
      const current = this.diskSnapshot ?? this.cache.get<BulkIndex>(BULK_METADATA_KEY);
      if (current?.snapshotId !== request.snapshotId) throw expiredPage();
    }
    return this.withSnapshot((snapshot, signal) => readBulkPage(snapshot, request, signal));
  }

  private async withSnapshot<T>(consume: (snapshot: BulkSnapshot, signal: AbortSignal) => Promise<T>): Promise<T> {
    const callerSignal = currentRequestSignal();
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, this.lifecycle.signal])
      : this.lifecycle.signal;
    // One producer owns the metadata deadline, rebuild and failure backoff.
    // Cancelling a reader only stops that producer when no readers remain.
    return withRequestSignal(signal, async () => {
      const snapshot = await shareRequest(this.snapshotReads, BULK_PAYLOAD_KEY, () => this.startSnapshotRead());
      signal.throwIfAborted();
      return consume(snapshot, signal);
    });
  }

  private async startSnapshotRead(): Promise<BulkSnapshot> {
    // The last cancellation releases the shared entry before file cleanup ends.
    if (this.activeRead) {
      await this.activeRead.catch(() => undefined);
      currentRequestSignal()?.throwIfAborted();
    }
    this.activeRead = this.readSnapshot();
    try {
      return await this.activeRead;
    } finally {
      this.activeRead = undefined;
    }
  }

  private async readSnapshot(): Promise<BulkSnapshot> {
    try {
      const bulkInfo = await this.getBulkInfoIfUpdateCheckDue();
      const cachedPayload = this.cache.getWithStats<string>(BULK_PAYLOAD_KEY);
      const cachedMetadata = this.cache.get<BulkIndex>(BULK_METADATA_KEY);
      const memorySnapshot = cachedPayload && cachedMetadata ? { ...cachedMetadata, payload: cachedPayload } : undefined;
      const diskPayload = await this.getDiskSnapshotIfCurrent(bulkInfo);
      currentRequestSignal()?.throwIfAborted();
      if (memorySnapshot && (!bulkInfo || memorySnapshot.updatedAt === bulkInfo.updated_at)) {
        if (bulkInfo) {
          // Only a successful upstream check renews the fallback's lifetime.
          this.cache.updateTTL(BULK_PAYLOAD_KEY, this.snapshotRetention);
          this.cache.updateTTL(BULK_METADATA_KEY, this.snapshotRetention);
        }
        return memorySnapshot;
      }

      if (diskPayload) {
        return diskPayload;
      }

      // A failed check and a check that is not yet due both lack metadata.
      // Without a fallback, propagate the failure until the retry window opens.
      if (this.refreshFailure) throw this.refreshFailure;

      try {
        return await this.rebuildSerializedSnapshot(bulkInfo);
      } catch (error) {
        currentRequestSignal()?.throwIfAborted();
        // Keep serving the last complete snapshot, but do not suppress a
        // failed refresh for the full metadata-check interval.
        this.nextUpdateCheckAt = Date.now() + this.refreshFailureRetryInterval;
        this.refreshFailure = error instanceof Error ? error : new Error('Bulk refresh failed');
        if (memorySnapshot) {
          mcpLogger.warn(
            { operation: 'bulk_snapshot_refresh', error },
            'Serving stale bulk snapshot after refresh failure'
          );
          return memorySnapshot;
        }

        const staleDiskPayload = await this.getDiskSnapshotIfCurrent();
        if (staleDiskPayload) {
          mcpLogger.warn(
            { operation: 'bulk_snapshot_refresh', error },
            'Serving stale disk bulk snapshot after refresh failure'
          );
          return staleDiskPayload;
        }

        throw error;
      }
    } catch (error) {
      const signal = currentRequestSignal();
      if (signal?.aborted) {
        // Metadata may already have identified a newer revision. Do not let a
        // cancelled reader make the stale disk snapshot appear current until
        // the normal daily check.
        this.lastUpdateCheck = 0;
        this.nextUpdateCheckAt = 0;
        signal.throwIfAborted();
      }
      throw new ScryfallAPIError(
        `Failed to retrieve card database: ${error instanceof Error ? error.message : 'Unknown error'}`,
        500,
        'resource_error'
      );
    }
  }

  /**
   * Returns remote bulk metadata when the update check interval has elapsed.
   */
  private async getBulkInfoIfUpdateCheckDue(): Promise<BulkDataInfo | undefined> {
    if (Date.now() < this.nextUpdateCheckAt) {
      return undefined;
    }

    this.lastUpdateCheck = Date.now();
    this.refreshFailure = undefined;

    try {
      const bulkInfo = await this.getOracleCardsBulkInfo();
      this.nextUpdateCheckAt = Date.now() + this.updateCheckInterval;
      return bulkInfo;
    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      this.nextUpdateCheckAt = Date.now() + this.refreshFailureRetryInterval;
      this.refreshFailure = error instanceof Error ? error : new Error('Bulk metadata unavailable');
      mcpLogger.warn({ operation: 'bulk_update_check', error }, 'Failed to check for bulk data updates');
      return undefined;
    }
  }

  /**
   * Returns the oracle cards bulk metadata entry from Scryfall.
   */
  private async getOracleCardsBulkInfo(): Promise<BulkDataInfo> {
    const bulkDataInfo = await this.scryfallClient.getBulkDataInfo();
    const oracleCards = bulkDataInfo.find(item => item.type === 'oracle_cards');

    if (!oracleCards) {
      throw new Error('Oracle cards bulk data not found');
    }

    return oracleCards;
  }

  /**
   * Downloads fresh bulk card data and stores the serialized resource snapshot.
   */
  private async rebuildSerializedSnapshot(knownBulkInfo?: BulkDataInfo): Promise<BulkSnapshot> {
    const oracleCards = knownBulkInfo ?? await this.getOracleCardsBulkInfo();
    currentRequestSignal()?.throwIfAborted();
    const snapshotFile = await this.writeSerializedSnapshotFile(oracleCards);
    try {
      currentRequestSignal()?.throwIfAborted();
      const { index, payloadBytes } = snapshotFile;
      const { totalCards } = index;
      const { maxMemoryBytes, maxSize } = this.cache.getStats();
      const indexBytes = 256 + index.pages.length * 128;

      this.lastBuildDiagnostics = {
        totalCards,
        retainedChunks: 0,
        payloadBytes,
        cached: false,
      };

      if (payloadBytes + indexBytes > maxMemoryBytes || maxSize < 2) {
        const oversizeReason = maxSize < 2 ? 'Snapshot and page index require two cache entries' :
          'Payload and index size ' + (payloadBytes + indexBytes) + ' bytes exceeds cache memory limit ' + maxMemoryBytes + ' bytes';
        this.lastBuildDiagnostics = {
          ...this.lastBuildDiagnostics,
          oversizeReason,
        };
        mcpLogger.warn(
          {
            operation: 'bulk_snapshot_cache',
            payloadBytes,
            maxMemoryBytes,
            totalCards,
          },
          'Bulk snapshot exceeds in-memory cache limit'
        );
        await this.clearDiskSnapshot();
        this.diskSnapshot = { ...index, path: snapshotFile.path, expiresAt: Date.now() + this.snapshotRetention };
        this.cache.delete(BULK_PAYLOAD_KEY);
        this.cache.delete(BULK_METADATA_KEY);
        return this.diskSnapshot;
      }

      const payload = await readFile(snapshotFile.path, { encoding: 'utf-8', signal: currentRequestSignal() });
      currentRequestSignal()?.throwIfAborted();
      this.cache.set(BULK_PAYLOAD_KEY, payload, this.snapshotRetention, { sizeBytes: payloadBytes });
      this.cache.set(BULK_METADATA_KEY, index, this.snapshotRetention, { sizeBytes: indexBytes });
      await this.clearDiskSnapshot();
      this.lastBuildDiagnostics.cached = this.cache.get<string>(BULK_PAYLOAD_KEY) === payload;
      return { ...index, payload };
    } finally {
      if (this.diskSnapshot?.path !== snapshotFile.path) {
        await this.deleteFile(snapshotFile.path);
      }
    }
  }

  private async writeSerializedSnapshotFile(oracleCards: BulkDataInfo): Promise<SerializedSnapshotFile> {
    await mkdir(this.diskCacheDir, { recursive: true });
    if (!oracleCards.updated_at || oracleCards.updated_at.length > 128) throw new Error('Invalid bulk update timestamp');
    const index: BulkIndex = { snapshotId: randomUUID(), updatedAt: oracleCards.updated_at, totalCards: 0, pages: [] };
    const stem = join(this.diskCacheDir, 'oracle-cards-' + this.diskSnapshotOwner + '-' + index.snapshotId);
    const finalPath = stem + '.json';
    const tempPath = stem + '.tmp';
    const handle = await open(tempPath, 'wx');
    let payloadChars = 0;
    let fileBytes = 0;

    const writePart = async (part: string): Promise<void> => {
      const buffer = Buffer.from(part);
      let offset = 0;
      while (offset < buffer.length) {
        currentRequestSignal()?.throwIfAborted();
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
        if (!bytesWritten) throw new Error('Incomplete bulk snapshot write');
        offset += bytesWritten;
      }
      fileBytes += buffer.length;
      payloadChars += part.length;
    };

    try {
      await writePart(
        `{"object":"bulk_data","type":"oracle_cards","updated_at":${JSON.stringify(oracleCards.updated_at)},"data":[`
      );

      for await (const card of this.scryfallClient.streamBulkData(oracleCards.download_uri)) {
        const serializedCard = JSON.stringify(this.filterCardFields(card));
        const separator = index.totalCards ? ',' : '';
        indexCard(index, fileBytes + separator.length, payloadChars + separator.length, serializedCard);
        await writePart(separator + serializedCard);
      }

      await writePart('],"total_cards":' + index.totalCards + '}');
      await handle.close();
      currentRequestSignal()?.throwIfAborted();
      await rename(tempPath, finalPath);
    } catch (error) {
      await handle.close().catch(() => undefined);
      await this.deleteFile(tempPath);
      throw error;
    }

    return {
      path: finalPath,
      index,
      payloadBytes: payloadChars * 2,
    };
  }

  private async getDiskSnapshotIfCurrent(bulkInfo?: BulkDataInfo) {
    if (!this.diskSnapshot) {
      return undefined;
    }

    if (Date.now() >= this.diskSnapshot.expiresAt) {
      await this.clearDiskSnapshot();
      return undefined;
    }
    if (bulkInfo && this.diskSnapshot.updatedAt !== bulkInfo.updated_at) {
      return undefined;
    }

    try {
      await access(this.diskSnapshot.path);
      currentRequestSignal()?.throwIfAborted();
      if (bulkInfo) this.diskSnapshot.expiresAt = Date.now() + this.snapshotRetention;
      return this.diskSnapshot;
    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      mcpLogger.warn(
        { operation: 'bulk_snapshot_disk_cache', error },
        'Failed to read disk bulk snapshot'
      );
      this.diskSnapshot = undefined;
      return undefined;
    }
  }

  private async clearDiskSnapshot(): Promise<void> {
    if (!this.diskSnapshot) {
      return;
    }

    const path = this.diskSnapshot.path;
    this.diskSnapshot = undefined;

    try {
      await unlink(path);
    } catch {
      // Best-effort cleanup of temp cache files.
    }
  }

  private async deleteFile(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch {
      // Best-effort cleanup of temp cache files.
    }
  }

  /**
   * Filters card fields to reduce memory usage
   */
  private filterCardFields(card: ScryfallCard): BulkCardProjection {
    // Keep only essential fields for most use cases
    const filtered: BulkCardProjection = {
      object: card.object,
      id: card.id,
      oracle_id: card.oracle_id,
      name: card.name,
      lang: card.lang,
      released_at: card.released_at,
      uri: card.uri,
      scryfall_uri: card.scryfall_uri,
      layout: card.layout,
      highres_image: card.highres_image,
      image_status: card.image_status,
      mana_cost: card.mana_cost,
      cmc: card.cmc,
      type_line: card.type_line,
      oracle_text: card.oracle_text,
      power: card.power,
      toughness: card.toughness,
      colors: card.colors,
      color_identity: card.color_identity,
      keywords: card.keywords,
      legalities: card.legalities,
      games: card.games,
      reserved: card.reserved,
      foil: card.foil,
      nonfoil: card.nonfoil,
      finishes: card.finishes,
      oversized: card.oversized,
      promo: card.promo,
      reprint: card.reprint,
      variation: card.variation,
      set_id: card.set_id,
      set: card.set,
      set_name: card.set_name,
      set_type: card.set_type,
      set_uri: card.set_uri,
      set_search_uri: card.set_search_uri,
      scryfall_set_uri: card.scryfall_set_uri,
      rulings_uri: card.rulings_uri,
      prints_search_uri: card.prints_search_uri,
      collector_number: card.collector_number,
      digital: card.digital,
      rarity: card.rarity,
      artist: card.artist,
      border_color: card.border_color,
      frame: card.frame,
      full_art: card.full_art,
      textless: card.textless,
      booster: card.booster,
      story_spotlight: card.story_spotlight,
      edhrec_rank: card.edhrec_rank,
      prices: card.prices,
      image_uris: card.image_uris,
      related_uris: card.related_uris,
      card_faces: card.card_faces
    };

    return filtered;
  }

  /**
   * Gets resource metadata
   */
  getMetadata() {
    const stats = this.cache.getStats();
    const ttl = this.cache.getTTL(BULK_PAYLOAD_KEY);
    
    return {
      uri: this.uri,
      name: this.name,
      description: this.description,
      mimeType: this.mimeType,
      cache_stats: stats,
      cache_ttl_remaining: ttl,
      last_build: this.lastBuildDiagnostics,
      last_update_check: new Date(this.lastUpdateCheck).toISOString(),
      next_update_check: new Date(this.nextUpdateCheckAt).toISOString()
    };
  }

  /**
   * Forces a refresh of the bulk data
   */
  async forceRefresh(): Promise<void> {
    // A warm read may have already selected the snapshot being invalidated.
    const pending = this.snapshotReads.get(BULK_PAYLOAD_KEY);
    if (pending) await pending.promise.catch(() => undefined);
    this.cache.delete(BULK_PAYLOAD_KEY);
    this.cache.delete(BULK_METADATA_KEY);
    await this.clearDiskSnapshot();
    this.lastUpdateCheck = 0;
    this.nextUpdateCheckAt = 0;
    await this.withSnapshot(async () => undefined);
  }

  async destroy(): Promise<void> {
    this.lifecycle.abort();
    await this.activeRead?.catch(() => undefined);
    await this.clearDiskSnapshot();
  }

  /**
   * Gets cache statistics
   */
  getCacheStats() {
    return this.cache.getStats();
  }

  getLastBuildDiagnostics(): BulkBuildDiagnostics {
    return this.lastBuildDiagnostics;
  }
}
