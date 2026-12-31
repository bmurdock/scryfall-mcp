import { describe, expect, it } from 'vitest';
import { AnalyzeDeckCompositionTool, parseDeckListEntries } from '../src/tools/analyze-deck-composition.js';
import { RateLimitError, ScryfallAPIError } from '../src/types/mcp-types.js';

const islandCard = {
  id: 'island',
  name: 'Island',
  cmc: 0,
  type_line: 'Basic Land - Island',
  prices: { usd: '0.01' },
  rarity: 'common',
  color_identity: [],
};

const optCard = {
  id: 'opt',
  name: 'Opt',
  cmc: 1,
  type_line: 'Instant',
  prices: { usd: '0.05' },
  rarity: 'common',
  color_identity: ['U'],
};

describe('parseDeckListEntries', () => {
  it('preserves commas inside card names', () => {
    expect(parseDeckListEntries('1 Baral, Chief of Compliance\n1 Ral, Storm Conduit')).toEqual([
      { name: 'Baral, Chief of Compliance', quantity: 1 },
      { name: 'Ral, Storm Conduit', quantity: 1 },
    ]);
  });

  it('preserves Arena set and collector suffixes as printing identifiers', () => {
    expect(parseDeckListEntries('Commander\n1 Sanar, Unfinished Genius (SOS) 223\n\nDeck\n5 Island (SOS) 274')).toEqual([
      { name: 'Sanar, Unfinished Genius', quantity: 1, printing: 'sos/223' },
      { name: 'Island', quantity: 5, printing: 'sos/274' },
    ]);
  });

  it('merges repeated printings separately from other editions and unspecified versions', () => {
    expect(parseDeckListEntries('1 Bolt (LEA) 161\n2 Bolt (lea) 161\n3 Bolt (M11) 149\n1 Bolt')).toEqual([
      { name: 'Bolt', quantity: 3, printing: 'lea/161' },
      { name: 'Bolt', quantity: 3, printing: 'm11/149' },
      { name: 'Bolt', quantity: 1 },
    ]);
  });

  it('includes commander and main-deck entries but excludes companion and sideboard sections', () => {
    expect(parseDeckListEntries([
      'Commander',
      '1 Atraxa, Praetors\' Voice',
      'Deck',
      '1 Sol Ring',
      'Sideboard',
      '1 Fae of Wishes',
      'Companion',
      '1 Jegantha, the Wellspring',
      'Main Deck',
      '1 Arcane Signet',
    ].join('\n'))).toEqual([
      { name: 'Atraxa, Praetors\' Voice', quantity: 1 },
      { name: 'Sol Ring', quantity: 1 },
      { name: 'Arcane Signet', quantity: 1 },
    ]);
  });
});

describe('AnalyzeDeckCompositionTool Brawl land recommendations', () => {
  it('rejects mismatched printing names instead of analyzing a different card', async () => {
    const tool = new AnalyzeDeckCompositionTool({ getCard: async () => islandCard } as never);
    const result = await tool.execute({ deck_list: '1 Lightning Bolt (SOS) 274' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/sos\/274.*Island.*Lightning Bolt/i);
  });

  it('keeps unpriced requested printings and accepts the name of either face', async () => {
    const tool = new AnalyzeDeckCompositionTool({ getCard: async () => ({
      ...optCard, name: 'Fire // Ice', card_faces: [{ name: 'Fire' }, { name: 'Ice' }],
      prices: { usd: null }, set: 'apc', collector_number: '128',
    }) } as never);
    const result = await tool.execute({ deck_list: '1 Ice (APC) 128' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('APC #128');
    expect(result.content[0].text).toContain('USD price unavailable');
    expect(result.content[0].text).not.toContain('$0.00');
  });

  it('documents the newline-delimited deck grammar that the parser accepts', () => {
    const tool = new AnalyzeDeckCompositionTool({} as never);
    const description = tool.inputSchema.properties.deck_list.description;

    expect(description).toContain('one card per line');
    expect(description).not.toContain('comma-separated');
  });

  it('does not recommend reducing realistic 100-card Brawl land counts', async () => {
    const client = {
      getCard: async ({ identifier }: { identifier: string }) => identifier === 'Island' ? islandCard : optCard,
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '38 Island\n62 Opt',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Total Cards: 100');
    expect(result.content[0].text).toContain('lands: 38');
    expect(result.content[0].text).not.toContain('Consider reducing lands');
  });

  it('uses exact card lookup before fuzzy fallback for parsed deck names', async () => {
    const calls: Array<{ identifier: string; match?: string }> = [];
    const client = {
      getCard: async ({ identifier, match }: { identifier: string; match?: string }) => {
        calls.push({ identifier, match });

        if (identifier === 'Lightning Bolt' && match === 'exact') {
          throw new ScryfallAPIError('Not found', 404);
        }

        return {
          ...optCard,
          name: identifier === 'Lightning Bolt' ? 'Lightning Bolt' : identifier,
        };
      },
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '1 Lightning Bolt',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      { identifier: 'Lightning Bolt', match: 'exact' },
      { identifier: 'Lightning Bolt', match: undefined },
    ]);
    expect(result.content[0].text).toContain('Fuzzy name resolutions');
    expect(result.content[0].text).toContain('Lightning Bolt -> Lightning Bolt');
  });

  it('returns an explicit rate-limit message when no deck cards can be fetched', async () => {
    const client = {
      getCard: async () => {
        throw new RateLimitError('Rate limit exceeded', 60);
      },
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '1 Opt',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Rate limit exceeded. Retry after 60s. No deck analysis was produced.');
  });

  it('returns a partial analysis warning when rate limiting interrupts deck fetches', async () => {
    const client = {
      getCard: async ({ identifier }: { identifier: string }) => {
        if (identifier === 'Opt') {
          throw new RateLimitError('Rate limit exceeded', 30);
        }

        return islandCard;
      },
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '1 Island\n1 Opt',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Partial analysis');
    expect(result.content[0].text).toContain('Retry after 30s');
    expect(result.content[0].text).toContain('1 card name was not analyzed');
    expect(result.content[0].text).toContain('Total Cards: 2');
  });

  it('reports unresolved quantities and suppresses recommendations for low-coverage analysis', async () => {
    const client = {
      getCard: async ({ identifier }: { identifier: string }) => {
        if (identifier === 'Missing Card') {
          throw new ScryfallAPIError('Not found', 404);
        }

        return islandCard;
      },
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '1 Island\n9 Missing Card',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Total Cards: 10');
    expect(result.content[0].text).toContain('Analyzed Cards: 1 of 10');
    expect(result.content[0].text).toContain('9x Missing Card');
    expect(result.content[0].text).toContain('Recommendations omitted');
    expect(result.content[0].text).not.toContain('Consider adding');
  });

  it('suppresses type-dependent recommendations whenever analysis is incomplete', async () => {
    const client = {
      getCard: async ({ identifier }: { identifier: string }) => {
        if (identifier === 'Missing Card') {
          throw new ScryfallAPIError('Not found', 404);
        }

        return identifier === 'Island' ? islandCard : optCard;
      },
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '38 Island\n47 Opt\n15 Missing Card',
      format: 'brawl',
      strategy: 'combo',
    });

    expect(result.content[0].text).toContain('Analyzed Cards: 85 of 100');
    expect(result.content[0].text).toContain('Recommendations omitted');
    expect(result.content[0].text).not.toContain('Consider reducing lands');
  });

  it('groups mana values above seven into the displayed 7+ bucket', async () => {
    const client = {
      getCard: async () => ({ ...optCard, name: 'High-Cost Card', cmc: 8 }),
    };
    const tool = new AnalyzeDeckCompositionTool(client as never);

    const result = await tool.execute({
      deck_list: '2 High-Cost Card',
      strategy: 'unknown',
    });

    expect(result.content[0].text).toContain('7+ CMC: 2');
  });

  it('counts each main-deck type by quantity and skips lookups for excluded sections', async () => {
    const getCard = vi.fn().mockResolvedValue({
      ...optCard,
      name: 'Steel Overseer',
      type_line: 'Artifact Creature — Construct',
    });
    const tool = new AnalyzeDeckCompositionTool({ getCard } as never);
    const result = await tool.execute({
      deck_list: 'Deck\n2 Steel Overseer\nSideboard\n1 Duress\nCompanion\n1 Jegantha, the Wellspring',
    });

    expect(result.isError).toBeUndefined();
    expect(getCard).toHaveBeenCalledTimes(1);
    expect(getCard.mock.calls[0][0]).toMatchObject({ identifier: 'Steel Overseer' });
    expect(result.content[0].text).toContain('Total Cards: 2');
    expect(result.content[0].text).toContain('creatures: 2');
    expect(result.content[0].text).toContain('artifacts: 2');
  });
});

describe('deck report type lines', () => {
  it.each([
    ['transform', 24, false],
    ['modal_dfc', 28, true],
  ])('counts playable land sources separately for %s cards', async (layout, sources, cut) => {
    const tool = new AnalyzeDeckCompositionTool({
      getCard: async ({ identifier }: { identifier: string }) =>
        identifier === 'Island' ? islandCard : identifier === 'Opt' ? optCard : {
          ...optCard, layout, type_line: 'Enchantment // Land',
          card_faces: [{ type_line: 'Enchantment' }, { type_line: 'Land' }],
        },
    } as never);
    const { content } = await tool.execute({
      deck_list: '24 Island\n4 Two Faces\n32 Opt', format: 'modern',
    });
    expect(content[0].text).toContain('lands: 28');
    expect(content[0].text).toContain('Playable land sources: ' + sources);
    expect(content[0].text.includes('Consider reducing lands by 4')).toBe(cut);
  });

  it('counts kindred, battle, and repeated face types by quantity', async () => {
    const tool = new AnalyzeDeckCompositionTool({
      getCard: async ({ identifier }: { identifier: string }) => ({
        ...optCard,
        name: identifier,
        type_line: identifier === 'Nameless Inversion' ? 'Kindred Instant — Shapeshifter'
          : 'Battle — Siege // Battle — Siege',
      }),
    } as never);

    const result = await tool.execute({ deck_list: '2 Nameless Inversion\n1 Double-faced Battle' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('kindreds: 2');
    expect(result.content[0].text).toContain('instants: 2');
    expect(result.content[0].text).toContain('battles: 1');
  });
});

describe('AnalyzeDeckCompositionTool input bounds', () => {
  it('rejects extreme quantities before fetching card data', async () => {
    const getCard = vi.fn();
    const tool = new AnalyzeDeckCompositionTool({ getCard } as never);

    const result = await tool.execute({ deck_list: '1001 Island' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('quantity cannot exceed 1000');
    expect(getCard).not.toHaveBeenCalled();
  });

  it('rejects more than 100 unique card names before fetching card data', async () => {
    const getCard = vi.fn();
    const tool = new AnalyzeDeckCompositionTool({ getCard } as never);
    const deckList = Array.from({ length: 101 }, (_, index) => `Card ${index}`).join('\n');

    const result = await tool.execute({ deck_list: deckList });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('cannot contain more than 100 unique card names');
    expect(getCard).not.toHaveBeenCalled();
  });

  it('caps mana-curve bars independently of card quantity', async () => {
    const tool = new AnalyzeDeckCompositionTool({
      getCard: vi.fn().mockResolvedValue({
        name: 'Opt',
        cmc: 1,
        type_line: 'Instant',
        rarity: 'common',
        prices: {},
        color_identity: ['U'],
      }),
    } as never);

    const result = await tool.execute({ deck_list: '1000 Opt' });
    const bar = result.content[0].text.match(/1 CMC: 1000 (█+)/)?.[1];

    expect(result.isError).toBeUndefined();
    expect(bar).toHaveLength(40);
  });
});
