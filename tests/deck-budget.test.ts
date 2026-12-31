import { describe, expect, it, vi } from 'vitest';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { recordCardFetch } from '../src/services/card-lookup.js';
import { RateLimitError, ScryfallAPIError } from '../src/types/mcp-types.js';
import type { ScryfallCard } from '../src/types/scryfall-api.js';

function card(name: string, usd: string | null, extra: object = {}) {
  return {
    id: name, oracle_id: name, name, type_line: 'Enchantment', cmc: 3, oracle_text: 'Draw a card.',
    color_identity: ['B'], prices: { usd }, set: 'abc', collector_number: '1', games: ['paper'],
    legalities: { commander: 'legal', modern: 'legal' }, scryfall_uri: 'https://scryfall.com/card/abc/1/test',
    ...extra,
  } as ScryfallCard;
}
const chief = card('Chief', '0.11', { color_identity: ['B', 'R'], type_line: 'Legendary Creature' });
const engine = card('Engine', '10.29');
const cheap = card('Affordable', '1.30', { color_identity: ['R'] });
function fixture(pool: ScryfallCard[] = [], extra: Record<string, ScryfallCard> = {}) {
  const cards = new Map(Object.entries({
    Chief: chief, Engine: engine, 'abc/1': engine, Missing: card('Missing', null), ...extra,
  }));
  const getCard = vi.fn(async ({ identifier }: { identifier: string }) => {
    const match = cards.get(identifier);
    if (!match) throw new ScryfallAPIError('Not found', 404);
    return match;
  });
  const searchCards = vi.fn(async ({ query }: { query: string }) => ({ query, data: pool }));
  const tool = new AnalyzeDeckCompositionTool({ getCard, searchCards } as never);
  return { tool, searchCards, getCard };
}
const deck = { deck_list: 'Commander\nChief\nDeck\nEngine', format: 'commander' };

describe('current deck budget', () => {
  it('prices quantities, separates requested and estimated copies and excludes inactive sections', async () => {
    const { tool, searchCards } = fixture();
    const result = await tool.execute({
      deck_list: 'Commander\nChief\nDeck\n2 Engine (ABC) 1\nEngine\nSideboard\nEngine\nMaybeboard\nEngine\nCompanion\nEngine',
      budget_usd: 30.98,
    });
    expect(result.structuredContent?.pricing).toMatchObject({
      currency: 'usd', known_total: 30.98, priced: 4, specified_copies: 2, estimated_copies: 2,
      budget_status: 'within', over_budget_by: 0, complete: true, projected_known_total: 30.98,
    });
    expect(result.content[0].text).toContain('Estimated total $30.98');
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('explains why set-only imports skip reprint searches', async () => {
    const { tool, searchCards } = fixture();
    const result = await tool.execute({ ...deck, deck_list: 'Engine (ABC)', max_card_price: 1 });
    expect(result.structuredContent?.pricing).toMatchObject({ estimated_copies: 1, swaps: [] });
    expect(result.content[0].text).toContain('Reprint searches skipped');
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('leaves totals unavailable when all prices are unknown', async () => {
    const { tool } = fixture();
    const result = await tool.execute({ deck_list: 'Missing', budget_usd: 20 });
    expect(result.structuredContent?.pricing).toMatchObject({
      known_total: null, projected_known_total: null, budget_status: 'unknown', priced: 0, unpriced: 1,
    });
    expect(result.content[0].text).toContain('No current USD quotes');
    expect(result.content[0].text).not.toContain('$0.00');
  });

  it('distinguishes unresolved copies, missing quotes and stale quotes without claiming affordability', async () => {
    const stale = card('Stale', '8.99');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 7 * 3600_000);
    recordCardFetch(stale);
    clock.mockRestore();
    const { tool, searchCards } = fixture([cheap], { Stale: stale });
    const result = await tool.execute({ ...deck, deck_list: 'Engine\n2 Missing\nStale\n3 Unknown', budget_usd: 20, max_card_price: 2 });
    expect(result.structuredContent?.pricing).toMatchObject({
      known_total: 10.29, complete: false, budget_status: 'unknown', unresolved: 3, unpriced: 3,
      missing: [{ name: 'Missing', quantity: 2 }, { name: 'Stale', quantity: 1 }], swaps: [],
    });
    expect(result.structuredContent?.recommendations_omitted).toBe(true);
    expect(result.content[0].text).not.toContain('Within budget');
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('prefers cheaper printings, extends savings across copies and respects the search limit', async () => {
    const reprint = card('Engine', '2.02', { set: 'xyz', id: 'printing-2' });
    const { tool, searchCards } = fixture([cheap, reprint]);
    const result = await tool.execute({ deck_list: '3 Engine (ABC) 1\nChief', format: 'modern', budget_usd: 0, swap_limit: 1 });
    expect(result.structuredContent?.pricing).toMatchObject({
      known_total: 30.98, savings_usd: 24.81, projected_known_total: 6.17,
      swaps: [{ specified: true, from: 'Engine', to: 'Engine', quantity: 3, to_evidence: 'XYZ #1', savings_usd: 24.81 }],
    });
    expect(searchCards).toHaveBeenCalledTimes(1);
  });

  it('keeps substitutions to the same card and checks paper eligibility, legality and price', async () => {
    const edition = { set: 'xyz', id: 'xyz/1' };
    const { tool, searchCards } = fixture([cheap,
      card('Engine', '0.02', { ...edition, games: ['arena'] }),
      card('Engine', '0.03', { ...edition, legalities: { commander: 'banned' } }),
      card('Engine', '0.04', { ...edition, nonfoil: false }),
      card('Engine', '0.05', { ...edition, oracle_id: 'different' }),
      card('Engine', '2.00', edition),
    ]);
    const result = await tool.execute({ ...deck, max_card_price: 1.30 });
    expect(result.structuredContent?.pricing.swaps).toEqual([]);
    expect(searchCards).toHaveBeenCalledWith(expect.objectContaining({ unique: 'prints', order: 'usd' }));
  });

  it('excludes fuzzy matches from quotes, affordability and reprint suggestions', async () => {
    const { tool, getCard, searchCards } = fixture();
    getCard.mockRejectedValueOnce(new ScryfallAPIError('Not found', 404)).mockResolvedValueOnce(engine);
    const result = await tool.execute({ deck_list: '2 Engin', format: 'modern', budget_usd: 25 });
    expect(result.structuredContent).toMatchObject({
      recommendations_omitted: true, recommendations: [], quotes: [],
      pricing: { complete: false, known_total: null, fuzzy: 2, budget_status: 'unknown', swaps: [] },
    });
    expect(result.content[0].text).not.toContain('Within budget');
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('retains totals if a swap request is throttled and stops further searches', async () => {
    const { tool, searchCards } = fixture();
    searchCards.mockRejectedValueOnce(new RateLimitError('Wait', 30));
    const result = await tool.execute({ ...deck, budget_usd: 1 });
    expect(result.structuredContent?.pricing).toMatchObject({ known_total: 10.4, swaps: [], notes: [expect.stringContaining('rate limit')] });
    expect(searchCards).toHaveBeenCalledTimes(1);
  });

  it('skips searches without a format, without constraints or when disabled', async () => {
    const { tool, searchCards } = fixture();
    for (const args of [deck, { ...deck, swap_limit: 0, budget_usd: 1 }, { deck_list: 'Engine', max_card_price: 1 }]) {
      expect((await tool.execute(args)).isError).toBeUndefined();
    }
    expect(searchCards).not.toHaveBeenCalled();
  });

  it.each([{ budget_usd: -1 }, { max_card_price: 0.001 }, { swap_limit: 6 }, { budget_usd: '5' }, { max_card_price: Infinity }])(
    'rejects invalid constraints before lookup %j', async extra => {
      const { tool, getCard } = fixture();
      expect((await tool.execute({ ...deck, ...extra })).isError).toBe(true);
      expect(getCard).not.toHaveBeenCalled();
    });
});
