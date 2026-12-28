import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScryfallClient } from '../src/services/scryfall-client.js';
import { withRequestSignal } from '../src/services/request-context.js';
import { GetCardPricesTool } from '../src/tools/get-card-prices.js';
import { SearchAlternativesTool } from '../src/tools/search-alternatives.js';
import { BatchCardAnalysisTool } from '../src/tools/batch-card-analysis.js';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { GetCardTool } from '../src/tools/get-card.js';
import { AnalyzeCardPrompt } from '../src/prompts/analyze-card.js';
import { BuildDeckPrompt } from '../src/prompts/build-deck.js';
import { RateLimitError, ScryfallAPIError } from '../src/types/mcp-types.js';
import { expectLog } from './helpers/expected-logs.js';

function card(name: string, usd = '10.00') {
  return {
    object: 'card', name, id: name, oracle_id: 'oid-' + name, set: 'm11', collector_number: '149',
    set_name: 'Magic 2011', type_line: 'Instant', mana_cost: '{R}', cmc: 1, oracle_text: '',
    prices: { usd }, legalities: { modern: 'legal', vintage: 'restricted' }, rarity: 'common',
    color_identity: ['R'], colors: ['R'], games: ['paper'],
  };
}

describe('player price and name evidence', () => {
  let client: ScryfallClient;
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
    client = new ScryfallClient(undefined, undefined, 'DeckTest/1.0');
  });
  afterEach(() => { client.destroy(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('refreshes the same quote across pricing, deck advice and alternatives while leaving detail facts cached', async () => {
    let price = '10.00';
    const name = 'Lightning Bolt';
    const fetchMock = vi.fn(async (url: string) => {
      if (new URL(url).pathname === '/cards/search') {
        return Response.json({ object: 'list', total_cards: 2, has_more: false,
          data: [card('High Price', '6.00'), card('Low Price', '3.00')] });
      }
      return Response.json(card(name, price));
    });
    vi.stubGlobal('fetch', fetchMock);
    const quote = () => new GetCardPricesTool(client).execute({ card_identifier: name });
    const batch = () => new BatchCardAnalysisTool(client).execute({ card_list: [name, name], analysis_type: 'prices' });
    const detail = () => new GetCardTool(client).execute({ identifier: name });
    const pending = Promise.all([detail(), batch(), quote()]);
    await vi.advanceTimersByTimeAsync(2_000);
    const [oldDetail, oldBatch, oldQuote] = await pending;
    expect(oldDetail.content[0].text).toContain('10.00');
    expect(oldBatch.content[0].text).toContain('Total Value: USD 20.00');
    expect(oldQuote.content[0].text).toContain('$10.00');
    expect(oldQuote.content[0].text).toContain('M11 #149');
    expect(oldQuote.content[0].text).toContain('2025-01-01T00:00:00');
    const prompts = [new AnalyzeCardPrompt(client), new BuildDeckPrompt(client)];
    const promptArgs = { card_identifier: name, format: 'modern' };
    for (const prompt of prompts) {
      expect(await prompt.generatePrompt(promptArgs)).toContain('$10.00 (M11 #149 · retrieved 2025-01-01T00:00:00');
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    price = '4.00';
    vi.setSystemTime(new Date('2025-01-01T07:00:00Z'));
    const next = Promise.all([quote(), batch(), detail(),
      new AnalyzeDeckCompositionTool(client).execute({ deck_list: '1 ' + name }),
      new SearchAlternativesTool(client).execute({ target_card: name, direction: 'cheaper' }),
    ]);
    await vi.advanceTimersByTimeAsync(3_000);
    const [fresh, freshBatch, cachedDetail, deck, cheaper] = await next;
    expect(fresh.content[0].text).toContain('$4.00');
    expect(freshBatch.content[0].text).toContain('Total Value: USD 8.00');
    expect(freshBatch.content[0].text).toContain('M11 #149');
    for (const result of [fresh, freshBatch, cheaper]) expect(result.content[0].text).toContain('2025-01-01T07:00:00');
    expect(cachedDetail.content[0].text).not.toContain('10.00');
    expect(cachedDetail.content[0].text).toContain('Lightning Bolt');
    for (const prompt of prompts) {
      const message = await prompt.generatePrompt(promptArgs);
      expect(message).not.toContain('$10.00');
      expect(message).toContain('Cached quote expired');
    }
    expect(deck.content[0].text).not.toContain('10.00');
    expect(cheaper.content[0].text).toContain('Low Price');
    expect(cheaper.content[0].text).not.toContain('High Price');
    const search = fetchMock.mock.calls.find(([url]) => url.includes('/cards/search'))!;
    expect(new URL(search[0]).searchParams.get('q')).toContain('usd<=3.2');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await quote()).content[0].text).toContain('2025-01-01T07:00:00');
  });

  it.each(['prices', 'legality', 'synergy', 'composition', 'comprehensive'])(
    'discloses exact misses and fuzzy substitutions before %s conclusions', async analysis_type => {
      const getCard = vi.fn(async ({ identifier, match }) => {
        if (match === 'exact' && identifier === 'Ligtning Bolt') throw new ScryfallAPIError('Not found', 404);
        return card('Lightning Bolt');
      });
      const result = await new BatchCardAnalysisTool({ getCard } as never).execute({
        card_list: ['Ligtning Bolt', 'Lightning Bolt', 'Ligtning Bolt'], analysis_type, format: 'vintage',
      });
      const text = result.content[0].text;
      expect(text).toContain('Fuzzy name resolutions');
      expect(text.match(/Ligtning Bolt -> Lightning Bolt/g)).toHaveLength(1);
      expect(getCard.mock.calls.map(([p]) => p.match)).toEqual(['exact', 'exact', undefined]);
      if (analysis_type === 'prices') expect(text).toContain('Total Value: USD 30.00');
    });

  it.each([
    ['cheaper', '3.20', '3.21'], ['upgrade', '4.80', '4.79'],
  ])('checks the displayed printing against the %s threshold, including the boundary', async (direction, valid, invalid) => {
    const result = await new SearchAlternativesTool({
      getCard: async () => card('Target', '4.00'),
      searchCards: async () => ({ total_cards: 2, has_more: false, data: [
        card('Just outside', invalid), card('At boundary', valid),
      ] }),
    } as never).execute({ target_card: 'Target', direction });
    expect(result.content[0].text).toContain('At boundary');
    expect(result.content[0].text).not.toContain('Just outside');
    expect(result.content[0].text).toContain('Found 1 card:');
  });

  it('does not retry a throttled exact match as a fuzzy match', async () => {
    const getCard = vi.fn().mockRejectedValue(new RateLimitError('Slow down', 60));
    const result = await new BatchCardAnalysisTool({ getCard } as never).execute({ card_list: ['Card'], analysis_type: 'legality' });
    expect(result.isError).toBe(true);
    expect(getCard.mock.calls.map(([p]) => p.match)).toEqual(['exact']);
  });
});

describe('cold deck lookups through the shared Scryfall client', () => {
  let client: ScryfallClient;
  const names = Array.from({ length: 100 }, (_, i) => 'Card ' + i);
  const deck = (list: string[]) => new AnalyzeDeckCompositionTool(client)
    .execute({ deck_list: list.map(name => '1 ' + name).join('\n'), format: 'commander' });
  const identifiers = (init: RequestInit): string[] =>
    JSON.parse(String(init.body)).identifiers.map(({ name }: { name: string }) => name);
  const response = (list: string[]) => Response.json({
    object: 'list', data: list.map(name => card(name)).reverse(), not_found: [],
  });
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2025-01-01T00:00:00Z') });
    client = new ScryfallClient(undefined, undefined, 'DeckTest/1.0');
  });
  afterEach(() => { client.destroy(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it.each([0, 25])('resolves 100 names with %i exact misses within one default MCP request', async misses => {
    const starts: number[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      starts.push(Date.now());
      const path = new URL(url);
      if (path.pathname === '/cards/collection') {
        const list = identifiers(init);
        return Response.json({
          object: 'list', data: list.filter(n => !n.startsWith('Typo')).reverse().map(n => card(n)),
          not_found: list.filter(n => n.startsWith('Typo')).map(name => ({ object: 'card_identifier', name })),
        });
      }
      const name = path.searchParams.get('fuzzy') ?? path.searchParams.get('exact')!;
      return Response.json(card(name.replace('Typo', 'Card')));
    });
    vi.stubGlobal('fetch', fetchMock);
    const input = names.map((n, i) => i < misses ? n.replace('Card', 'Typo') : n);
    const result = deck(input);
    await vi.advanceTimersByTimeAsync(55_000);
    const output = (await result).content[0].text;
    expect(fetchMock).toHaveBeenCalledTimes(2 + misses);
    expect(starts.at(-1)! - starts[0]).toBeLessThan(14_000);
    expect(starts.slice(1).every((start, i) => start - starts[i] >= 500)).toBe(true);
    expect(output).toMatch(/Total Cards\D+100/);
    expect(output.match(/Typo \d+ -> Card \d+/g) ?? []).toHaveLength(misses);
    for (const [i, [url, init]] of fetchMock.mock.calls.slice(0, 2).entries()) {
      expect(url).toBe('https://api.scryfall.com/cards/collection');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({
        'User-Agent': 'DeckTest/1.0', Accept: 'application/json', 'Content-Type': 'application/json',
      });
      expect(identifiers(init)).toHaveLength(i ? 25 : 75);
    }
    for (const [url] of fetchMock.mock.calls.slice(2)) expect(new URL(url).searchParams.has('fuzzy')).toBe(true);
    if (!misses) {
      const batch = await new BatchCardAnalysisTool(client).execute({ card_list: names, analysis_type: 'prices' });
      expect(batch.content[0].text).toContain('Total Value: USD 1000.00');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  });

  it('handles mixed identifiers, reordered data, split names, omissions, cache hits and duplicate copies', async () => {
    const lookup = vi.fn(async (url: string, init: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === '/cards/collection') {
        return Response.json({ object: 'list', data: [
          card('Other', '4.00'), { ...card('Fire // Ice', '3.00'), card_faces: [{ name: 'Fire' }, { name: 'Ice' }] },
          card('Unrelated', '99.00'), card('Cold', '2.00'),
        ], not_found: [] });
      }
      return Response.json(card(u.searchParams.get('exact') ?? 'Printed', '1.00'));
    });
    vi.stubGlobal('fetch', lookup);
    await client.getCard({ identifier: 'Warm', match: 'exact' }, 'card_prices');
    const batch = new BatchCardAnalysisTool(client).execute({
      card_list: ['warm', 'Cold', 'Ice', 'Other', 'Cold', 'M11/149', 'Unaccounted'], analysis_type: 'prices',
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const text = (await batch).content[0].text;
    expect(text).toContain('Total Value: USD 14.00');
    expect(text).not.toContain('Unrelated');
    expect(lookup).toHaveBeenCalledTimes(4);
    const post = lookup.mock.calls.find(([url]) => url.endsWith('/collection'))!;
    expect(identifiers(post[1]).sort()).toEqual(['Cold', 'Ice', 'Other', 'Unaccounted']);
    expect(lookup.mock.calls.some(([url]) => url.endsWith('/cards/M11/149'))).toBe(true);
    expect(lookup.mock.calls.some(([url]) => new URL(url).searchParams.get('exact') === 'Unaccounted')).toBe(true);
  });

  it('retains only known cards and stops promptly when the second collection is throttled', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      init.body && identifiers(init).length === 75 ? response(identifiers(init)) :
        new Response('', { status: 429, headers: { 'retry-after': '120' } }));
    vi.stubGlobal('fetch', fetchMock);
    expectLog('warn', 'Rate limit exceeded');
    const result = deck(names);
    await vi.advanceTimersByTimeAsync(1_000);
    const text = (await result).content[0].text;
    expect(text).toContain('Partial analysis');
    expect(text).toContain('25 card names were not analyzed');
    expect(text).toContain('Retry after 120s');
    expect(text).toMatch(/recommendations.*omitted/i);
    await vi.advanceTimersByTimeAsync(125_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('detaches one cancelled consumer without losing a shared collection request', async () => {
    const list = names.slice(0, 6);
    let finish!: () => void;
    let signal!: AbortSignal;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>(resolve => {
      signal = init.signal!;
      finish = () => resolve(response(list));
    }));
    vi.stubGlobal('fetch', fetchMock);
    const first = new AbortController();
    const a = withRequestSignal(first.signal, () => deck(list)).catch(error => error);
    const b = deck([...list].reverse());
    await vi.advanceTimersByTimeAsync(1);
    first.abort();
    expect((await a).name).toBe('AbortError');
    expect(signal.aborted).toBe(false);
    expect(fetchMock.mock.calls[0][0]).toContain('/cards/collection');
    finish();
    await vi.advanceTimersByTimeAsync(1);
    expect((await b).content[0].text).toMatch(/Total Cards\D+6/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the active collection and skips the next one after its last caller cancels', async () => {
    let signal!: AbortSignal;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal = init.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const caller = new AbortController();
    const result = withRequestSignal(caller.signal, () => deck(names)).catch(error => error);
    await vi.advanceTimersByTimeAsync(1);
    caller.abort();
    expect((await result).name).toBe('AbortError');
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
