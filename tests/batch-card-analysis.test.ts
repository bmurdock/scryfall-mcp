import { recordCardFetch } from '../src/services/card-lookup.js';
import { describe, expect, it, vi } from 'vitest';
import { fetchCardsWithConcurrency } from '../src/tools/batch-card-analysis/fetcher.js';
import { analyzeComposition, analyzeLegality, analyzePrices, analyzeSynergy, generateSuggestions } from '../src/tools/batch-card-analysis/analyzers.js';
import type { ScryfallCard } from '../src/types/scryfall-api.js';
import { ScryfallAPIError } from '../src/types/mcp-types.js';

describe('fetchCardsWithConcurrency', () => {
  it('limits helper-level scheduled fetches to the configured concurrency for injected clients', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const mockClient = {
      getCard: vi.fn(async ({ identifier }: { identifier: string }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight -= 1;

        return {
          id: identifier,
          name: identifier,
          mana_cost: '',
          type_line: 'Instant',
          oracle_text: '',
          cmc: 1,
          legalities: { modern: 'legal' },
          prices: { usd: '1.00' },
          color_identity: ['R']
        };
      })
    };

    const cards = await fetchCardsWithConcurrency(
      mockClient as never,
      ['A', 'B', 'C', 'D', 'E', 'F'],
      2
    );

    expect(cards).toHaveLength(6);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('aggregates missing cards into a validation error', async () => {
    const mockClient = {
      getCard: vi.fn(async ({ identifier }: { identifier: string }) => {
        if (identifier === 'Missing Card') {
          throw new ScryfallAPIError('Not found', 404);
        }

        return {
          id: identifier,
          name: identifier,
          mana_cost: '',
          type_line: 'Instant',
          oracle_text: '',
          cmc: 1,
          legalities: { modern: 'legal' },
          prices: { usd: '1.00' },
          color_identity: ['R']
        };
      })
    };

    await expect(
      fetchCardsWithConcurrency(
        mockClient as never,
        ['Lightning Bolt', 'Missing Card'],
        2
      )
    ).rejects.toThrow('Cards not found: Missing Card');
  });

  it('fetches duplicate card names once while preserving requested output order', async () => {
    const mockClient = {
      getCard: vi.fn(async ({ identifier }: { identifier: string }) => ({
        id: identifier,
        name: identifier,
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'legal' },
        prices: { usd: '1.00' },
        color_identity: ['R']
      }))
    };

    const cards = await fetchCardsWithConcurrency(
      mockClient as never,
      ['Lightning Bolt', 'Lightning Bolt', 'Counterspell'],
      2
    );

    expect(mockClient.getCard).toHaveBeenCalledTimes(2);
    expect(mockClient.getCard).toHaveBeenNthCalledWith(1, { identifier: 'Lightning Bolt' });
    expect(mockClient.getCard).toHaveBeenNthCalledWith(2, { identifier: 'Counterspell' });
    expect(cards.map(card => card.name)).toEqual([
      'Lightning Bolt',
      'Lightning Bolt',
      'Counterspell'
    ]);
  });
});

describe('batch card analyzers', () => {
  it('uses both modal faces for mana symbols and Oracle text, counting each card only once', () => {
    const esika = {
      layout: 'modal_dfc', type_line: 'Legendary Creature — God // Legendary Enchantment',
      cmc: 3, color_identity: ['W', 'U', 'B', 'R', 'G'],
      card_faces: [
        { name: 'Esika, God of the Tree', mana_cost: '{1}{G}{G}', oracle_text: 'Vigilance' },
        { name: 'The Prismatic Bridge', mana_cost: '{W}{U}{B}{R}{G}', oracle_text: 'At the beginning of your upkeep, reveal cards.' },
      ],
    } as ScryfallCard;
    const result = analyzeComposition([esika]);
    expect(result).toContain('Green: 3 symbols');
    expect(result).toContain('White: 1 symbol\n');
    expect(result).toContain('alternative costs');
    expect(result).toContain('3: 1 card\n');
    const synergy = analyzeSynergy([esika]);
    expect(synergy).toContain('Vigilance: 1 card\n');
    expect(synergy).toContain('Legendary: 1 card\n');
    expect(synergy).not.toContain('//:');
  });

  it('avoids duplicating split costs or treating a transformed face as another spell', () => {
    const cards = [
      { layout: 'split', mana_cost: '{1}{R} // {1}{U}', type_line: 'Instant // Instant',
        card_faces: [{ mana_cost: '{1}{R}' }, { mana_cost: '{1}{U}', oracle_text: 'Scry 1.' }] },
      { layout: 'transform', type_line: 'Creature // Creature',
        card_faces: [{ mana_cost: '{1}{G}' }, { mana_cost: '', oracle_text: 'Flying' }] },
    ] as ScryfallCard[];
    const result = analyzeComposition(cards);
    for (const color of ['Red', 'Blue', 'Green']) expect(result).toContain(color + ': 1 symbol\n');
    const synergy = analyzeSynergy(cards);
    expect(synergy).toContain('Flying: 1 card\n');
    expect(synergy).toContain('Scry: 1 card\n');
    expect(synergy).toContain('Instant: 1 card\n');
  });

  it('preserves detailed legality output while counting statuses in one pass', () => {
    const result = analyzeLegality([
      {
        id: 'legal-card',
        name: 'Legal Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'legal' },
        prices: { usd: '1.00' },
        color_identity: ['U']
      },
      {
        id: 'banned-card',
        name: 'Banned Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'banned' },
        prices: { usd: '2.00' },
        color_identity: ['B']
      },
      {
        id: 'restricted-card',
        name: 'Restricted Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'restricted' },
        prices: { usd: '3.00' },
        color_identity: ['R']
      },
      {
        id: 'not-legal-card',
        name: 'Not Legal Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'not_legal' },
        prices: { usd: '4.00' },
        color_identity: ['G']
      }
    ] as never, 'modern');

    expect(result).toContain('- Legal: 1 cards');
    expect(result).toContain('- Banned: 1 cards');
    expect(result).toContain('- Restricted: 1 cards');
    expect(result).toContain('- Not Legal: 1 cards');
    expect(result).toContain('**Not Legal Cards:**\n- Not Legal Card');
    expect(result).toContain('- Banned Card');
    expect(result).toContain('- Restricted Card');
  });

  it('preserves price summaries and expensive-card ordering while parsing prices once', () => {
    const result = analyzePrices([
      {
        id: 'budget-card',
        name: 'Budget Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 1,
        legalities: { modern: 'legal' },
        prices: { usd: '0.75' },
        color_identity: ['U']
      },
      {
        id: 'moderate-card',
        name: 'Moderate Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 2,
        legalities: { modern: 'legal' },
        prices: { usd: '5.00' },
        color_identity: ['B']
      },
      {
        id: 'expensive-card',
        name: 'Expensive Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 3,
        legalities: { modern: 'legal' },
        prices: { usd: '12.50' },
        color_identity: ['R']
      },
      {
        id: 'premium-card',
        name: 'Premium Card',
        mana_cost: '',
        type_line: 'Instant',
        oracle_text: '',
        cmc: 4,
        legalities: { modern: 'legal' },
        prices: { usd: '20.00' },
        color_identity: ['G']
      }
    ] as never, 'usd');

    expect(result).toContain('- Total Value: USD 38.25');
    expect(result).toContain('- Cards with Prices: 4/4');
    expect(result).toContain('- Expensive (≥$10): 2 cards');
    expect(result).toContain('- Moderate ($1-$10): 1 cards');
    expect(result).toContain('- Budget (<$1): 1 cards');

    const expensiveSection = result.split('**Most Expensive Cards:**\n')[1] || '';
    expect(expensiveSection.indexOf('Premium Card')).toBeLessThan(expensiveSection.indexOf('Expensive Card'));
  });

  it.each([
    ['eur', '€10', '€20'],
    ['tix', 'TIX 10', 'TIX 20'],
  ] as const)('uses %s in price categories and suggestions', (currency, category, threshold) => {
    const cards = [{ name: 'Example', prices: { [currency]: '25.00' }, cmc: 1 }] as never;
    expect(analyzePrices(cards, currency)).toContain(`Expensive (≥${category})`);
    expect(generateSuggestions(cards, {
      currency, include_suggestions: true, analysis_type: 'prices', card_list: ['Example'],
    })).toContain(`expensive cards (≥${threshold})`);
  });

  it('suggests replacing banned/not-legal cards separately from repeated restricted copies', () => {
    const cards = [
      { id: 'restricted-1', name: 'Restricted Card', mana_cost: '', type_line: 'Artifact', oracle_text: '', cmc: 0,
        legalities: { vintage: 'restricted' }, prices: { usd: '1.00' }, color_identity: [] },
      { id: 'restricted-2', name: 'Restricted Card', mana_cost: '', type_line: 'Artifact', oracle_text: '', cmc: 0,
        legalities: { vintage: 'restricted' }, prices: { usd: '1.00' }, color_identity: [] },
      { id: 'banned', name: 'Banned Card', mana_cost: '', type_line: 'Artifact', oracle_text: '', cmc: 0,
        legalities: { vintage: 'banned' }, prices: { usd: '1.00' }, color_identity: [] },
      { id: 'not-legal', name: 'Not Legal Card', mana_cost: '', type_line: 'Artifact', oracle_text: '', cmc: 0,
        legalities: { vintage: 'not_legal' }, prices: { usd: '1.00' }, color_identity: [] }
    ];

    const result = generateSuggestions(cards as never, {
      format: 'vintage',
      currency: 'usd',
      include_suggestions: true,
      analysis_type: 'legality',
      card_list: cards.map(card => card.name)
    });

    expect(result).toContain('Consider replacing 2 cards that are not legal in vintage');
    expect(result).toContain('Reduce 1 extra copy of restricted cards to meet the one-copy limit in vintage');
  });

  it('does not suggest a restricted-card change for a single Vintage copy', () => {
    const card = {
      id: 'restricted', name: 'Restricted Card', mana_cost: '', type_line: 'Artifact', oracle_text: '', cmc: 0,
      legalities: { vintage: 'restricted' }, prices: { usd: '1.00' }, color_identity: []
    };
    const result = generateSuggestions([card] as never, {
      format: 'vintage', currency: 'usd', include_suggestions: true, analysis_type: 'legality', card_list: [card.name]
    });
    expect(result).not.toContain('Restricted Cards:');
    expect(result).not.toContain('Consider replacing');
  });
});

it('excludes lands from early plays while retaining zero-cost spells and modal spells', () => {
  const land = { type_line: 'Basic Land — Island', cmc: 0, prices: {} };
  const spell = { type_line: 'Instant // Land', layout: 'modal_dfc', cmc: 3, prices: {} };
  const cards = [...Array(21).fill(land), ...Array(39).fill(spell)];
  expect(generateSuggestions(cards, { currency: 'usd' } as never)).toContain('Early Game');
  const report = analyzeComposition([...cards, { type_line: 'Artifact', cmc: 0 }]);
  expect(report).toContain('- 0: 1 card');
  expect(report).toContain('- 3: 39 cards');
});

it('excludes stale or malformed quotes from both the subtotal and budget suggestions', () => {
  const cards = ['25.00', '30.00oops', '1.20'].map((usd, i) =>
    ({ name: 'Example ' + i, type_line: 'Instant', prices: { usd }, cmc: 1 } as ScryfallCard));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 7 * 3600_000);
  recordCardFetch(cards[0]);
  clock.mockRestore();
  const metrics = {};
  const text = analyzePrices(cards, 'usd', metrics);
  expect(metrics).toMatchObject({ pricing: { priced: 1, unpriced: 2, known_total: 1.2 } });
  expect(text).toContain('Known subtotal: USD 1.20');
  const advice = generateSuggestions(cards, {
    currency: 'usd', include_suggestions: true, analysis_type: 'prices', card_list: cards.map(card => card.name),
  });
  expect(advice).not.toContain('expensive cards');
});
