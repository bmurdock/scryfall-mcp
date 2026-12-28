import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CardDatabaseResource } from '../src/resources/card-database.js';
import { CacheService } from '../src/services/cache-service.js';
import { ScryfallClient } from '../src/services/scryfall-client.js';
import { expectLog } from './helpers/expected-logs.js';

const uri = 'https://data.scryfall.io/oracle-cards/oracle-cards-20261227220210.jsonl.gz';
const card = { object: 'card', id: 'first', name: 'Æther Vial', oracle_text: 'A\nB' };

function bulkSource(bytes: Uint8Array, downloadUrl = uri) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url === 'https://api.scryfall.com/bulk-data') {
      return Response.json({ object: 'list', data: [{
        object: 'bulk_data', type: 'oracle_cards', updated_at: '2026-12-27T22:02:10Z',
        jsonl_download_uri: downloadUrl, compressed_size: bytes.length,
      }] });
    }
    if (url !== downloadUrl) throw new Error('Unexpected bulk URL: ' + url);
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 23) controller.enqueue(bytes.slice(i, i + 23));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'application/gzip' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Scryfall Oracle Cards gzip JSON Lines contract', () => {
  let cache: CacheService;
  let client: ScryfallClient;
  let resource: CardDatabaseResource;
  beforeEach(() => {
    cache = new CacheService();
    client = new ScryfallClient(undefined, cache);
    resource = new CardDatabaseResource(client, cache);
  });
  afterEach(async () => {
    await resource.destroy();
    client.destroy();
    cache.destroy();
    vi.unstubAllGlobals();
  });

  it('reads actual metadata, decompresses across chunk boundaries, and follows pages without re-fetching', async () => {
    const cards = Array.from({ length: 251 }, (_, index) => ({ ...card, id: String(index) }));
    const fetchMock = bulkSource(gzipSync(cards.map(c => JSON.stringify(c)).join('\r\n')));
    const first = JSON.parse(await resource.getPage(resource.uri));
    expect(first.total_cards).toBe(251);
    const last = JSON.parse(await resource.getPage(first.next_page));
    expect([...first.data, ...last.data]).toEqual(cards);
    expect(last.has_more).toBe(false);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://api.scryfall.com/bulk-data', uri]);
  });

  it.each([
    ['a truncated archive', gzipSync(JSON.stringify(card) + '\n').subarray(0, -6)],
    ['a malformed line', gzipSync(JSON.stringify(card) + '\n{broken}\n')],
    ['an empty archive', gzipSync('')],
    ['a non-card response', gzipSync('{"object":"error"}\n')],
    ['an oversized record', gzipSync(JSON.stringify({ ...card, oracle_text: 'x'.repeat(1024 * 1024) }) + '\n')],
  ] as const)('rejects %s without publishing a partial snapshot', async (_, bytes) => {
    const fetchMock = bulkSource(bytes);
    await expect(resource.getPage(resource.uri)).rejects.toThrow(/bulk data/i);
    expect(fetchMock.mock.calls[1][0]).toBe(uri);
    expect(resource.getLastBuildDiagnostics().cached).toBe(false);
  });

  it('still streams a legacy JSON array when only download_uri is supplied', async () => {
    const url = 'https://data.scryfall.io/oracle-cards.json';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ data: [{ type: 'oracle_cards', updated_at: '2026-04-19T00:00:00Z', download_uri: url }] }))
      .mockResolvedValueOnce(Response.json([card]));
    vi.stubGlobal('fetch', fetchMock);
    expect(JSON.parse(await resource.getPage(resource.uri)).data).toEqual([card]);
    expect(fetchMock.mock.calls[1][0]).toBe(url);
  });

  it('uses the metadata format even when the download URL has no file extension', async () => {
    bulkSource(gzipSync(JSON.stringify(card)), 'https://data.scryfall.io/archive?revision=2');
    expect(JSON.parse(await resource.getPage(resource.uri)).data).toEqual([card]);
  });

  it('can refresh after missing download metadata without caching the failed response for a day', async () => {
    const fetchMock = bulkSource(gzipSync(JSON.stringify(card)));
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ type: 'oracle_cards', updated_at: '2026-12-27T22:02:10Z' }] }));
    expectLog('warn', 'Failed to check for bulk data updates');
    await expect(resource.getPage(resource.uri)).rejects.toThrow(/download URI/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await resource.forceRefresh();
    expect(JSON.parse(await resource.getPage(resource.uri)).data).toEqual([card]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
