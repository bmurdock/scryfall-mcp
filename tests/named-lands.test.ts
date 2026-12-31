import { describe, expect, it, vi } from 'vitest';
import { recordCardFetch } from '../src/services/card-lookup.js';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';
import { RateLimitError } from '../src/types/mcp-types.js';
import type { ScryfallCard } from '../src/types/scryfall-api.js';

const args = { color_requirements: 'BR', format: 'commander', budget: 'budget', named_lands: true };

function land(name: string, usd: string | null, overrides: object = {}) {
  return {
    name, id: name, oracle_id: name, set: 'tst', collector_number: '1',
    scryfall_uri: 'https://scryfall.com/card/tst/1/test', games: ['paper'], nonfoil: true,
    legalities: { commander: 'legal' }, type_line: 'Land', oracle_text: '{T}: Add {B} or {R}.',
    color_identity: ['B', 'R'], prices: { usd }, ...overrides,
  } as ScryfallCard;
}
function basic(name: string, colors: string) {
  return land(name, '0.10', { type_line: 'Basic Land — ' + name, color_identity: [...colors], oracle_text: '' });
}
const basics = [basic('Swamp', 'B'), basic('Mountain', 'R')];

function fixture(pool: ScryfallCard[], basicPool = basics) {
  const searchCards = vi.fn(async ({ query }: { query: string }) => ({
    data: query.includes('-t:basic') ? pool : basicPool,
  }));
  return { searchCards, tool: new SuggestManaBaseTool({ searchCards } as never) };
}

describe('priced Commander land plans', () => {
  it('verifies each printing, deduplicates nonbasics and totals copies without pricing open slots', async () => {
    const stale = land('Expired', '0.50');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 7 * 3600_000);
    recordCardFetch(stale);
    now.mockRestore();
    const pool = [
      stale, land('Expensive', '2.01'), land('Unknown', null), land('Invalid', 'NaN'),
      land('Wrong color', '0.25', { color_identity: ['G'] }),
      land('Banned', '0.25', { legalities: { commander: 'banned' } }),
      land('Digital', '0.25', { games: ['arena'] }), land('Foil', '0.25', { nonfoil: false }),
      land('Not a land', '0.25', { type_line: 'Instant // Land' }),
      land('Filter', '0.40', { oracle_text: '{1}, {T}: Add one mana of any color.', produced_mana: ['B', 'R'] }),
      land('Restricted', '0.10', { oracle_text: '{T}: Add one mana of any color. Activate only if you control an artifact.' }),
      land('Reprint', '1.50', { oracle_id: 'Cheap' }), land('Cheap', '0.30'),
      land('Boundary', '2.00'), land('Slow', '0.20', { oracle_text: 'Slow enters tapped.\n{T}: Add {B} or {R}.' }),
    ];
    const { tool, searchCards } = fixture(pool);
    const result = await tool.execute({ ...args, max_price: 2 });
    const plan = result.structuredContent!;
    expect(plan.land_pricing).toMatchObject({ max_price: 2, unfilled_slots: 1, known_usd: 6.1 });
    expect(plan.land_recommendations.duals.map(row => row.name)).toEqual(['Cheap', 'Boundary', 'Slow', 'Unfilled fixing slots']);
    expect(plan.land_recommendations.duals[3]).toMatchObject({ count: 1, unfilled: true });
    expect(plan.verification_query).toBe('t:land ci<=br f:commander');
    expect(searchCards).toHaveBeenCalledTimes(2);
    for (const [{ query }] of searchCards.mock.calls) {
      expect(query).toContain('ci<=br f:commander game:paper');
      expect(query).toContain('usd<=2');
    }
    expect(result.content[0].text).toContain('Known subtotal $6.10');
    expect(result.content[0].text).toContain('[TST #1](https://scryfall.com/card/tst/1/test)');
    expect(Object.values(plan.land_recommendations).flat().reduce((sum, row) => sum + row.count, 0)).toBe(plan.land_count);
  });

  it('fills utility slots once, never repeats a dual and enforces the tier ceiling', async () => {
    const pool = ['One', 'Two', 'Three', 'Four'].map(name => land(name, '1.00'));
    const utility = land('Cycle', '2.00', { oracle_text: '{T}: Add {B}.\n{2}, {T}: Draw a card.' });
    const { tool } = fixture([...pool, utility, land('Above tier', '5.01', { oracle_text: utility.oracle_text })]);
    const plan = (await tool.execute({ ...args, max_price: 10, special_requirements: ['utility_lands'] })).structuredContent!;
    expect(plan.land_pricing).toMatchObject({ max_price: 5, unfilled_slots: 1, known_usd: 9.4 });
    expect(plan.land_recommendations.utility).toMatchObject([{ name: 'Cycle', count: 1 }, { unfilled: true, count: 1 }]);
  });

  it('supports colorless basics and reports missing quotes without silently pricing them at zero', async () => {
    const { tool } = fixture([], [basic('Wastes', ''), ...basics]);
    const input = { ...args, color_requirements: 'C', named_lands: true, budget: 'no_limit' };
    const plan = (await tool.execute(input)).structuredContent!;
    expect(plan.land_recommendations.basics).toMatchObject([{ name: 'Wastes', count: 40, usd: 0.1 }]);
    expect(plan.land_pricing).toMatchObject({ known_usd: 4, max_price: null, unfilled_slots: 0 });
    const empty = (await tool.execute({ ...input, max_price: 0 })).structuredContent!;
    expect(empty.land_pricing).toMatchObject({ known_usd: null, unfilled_slots: 40 });
    expect(empty.land_recommendations.basics[0]).toMatchObject({ unfilled: true, count: 40 });
  });

  it('keeps category-only and non-Commander calls offline and rejects invalid controls', async () => {
    const { tool, searchCards } = fixture([]);
    const offline = { color_requirements: 'BR', format: 'commander' };
    for (const input of [offline, { ...offline, named_lands: false }, { ...offline, format: 'brawl' }, { ...offline, format: 'modern' }]) {
      const plan = await tool.execute(input);
      expect(plan.isError).toBeUndefined();
      expect(plan.structuredContent).not.toHaveProperty('land_pricing');
    }
    for (const extra of [{ max_price: 2, named_lands: undefined }, { max_price: -1 }, { max_price: NaN }, { max_price: '1' }, { named_lands: 1 },
      { max_price: 2, named_lands: false }, { format: 'modern', named_lands: true }]) {
      expect((await tool.execute({ ...args, ...extra })).isError).toBe(true);
    }
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('rejects colors outside marked commander identity before searching for lands', async () => {
    const searchCards = vi.fn();
    const getCard = vi.fn(async () => ({ name: 'Chief', color_identity: ['B'], type_line: 'Creature', mana_cost: '{B}' }));
    const tool = new SuggestManaBaseTool({ searchCards, getCard } as never);
    const result = await tool.execute({ ...args, deck_list: 'Commander\nChief' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('marked commanders');
    expect(searchCards).not.toHaveBeenCalled();
  });

  it('stops searching on rate limits', async () => {
    const { tool, searchCards } = fixture([]);
    searchCards.mockRejectedValueOnce(new RateLimitError('Try again later', 30));
    const result = await tool.execute(args);
    expect(result.isError).toBe(true);
    expect(searchCards).toHaveBeenCalledTimes(1);
  });
});
