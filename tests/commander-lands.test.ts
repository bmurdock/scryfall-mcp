import { describe, expect, it } from 'vitest';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';

describe('Commander land estimates', () => {
  const tool = new SuggestManaBaseTool();
  const args = { format: 'commander', color_requirements: 'BR', strategy: 'aggro', average_cmc: 2.9 };

  it.each([[0, 40], [10, 38], [20, 35]])('adjusts for %i cheap spells and allocates every slot', async (cheap, count) => {
    const result = await tool.execute({ ...args, cheap_draw_ramp_count: cheap, special_requirements: ['utility_lands'] });
    const plan = result.structuredContent!;
    expect(plan).toMatchObject({ land_count: count, land_estimate: {
      average_cmc: 2.9, cheap_draw_ramp_count: cheap, method: 'karsten', land_count: count,
    } });
    expect(result.content[0].text).toContain(plan.land_estimate!.explanation);
    expect(Object.values(plan.land_recommendations).flat().reduce((sum, row) => sum + row.count, 0)).toBe(count);
  });

  it.each([{}, { average_cmc: undefined, cheap_draw_ramp_count: 0 }, { deck_size: 99, cheap_draw_ramp_count: 0 }])(
    'retains the strategy fallback for %j', async extra => {
      const result = await tool.execute({ ...args, ...extra });
      expect(result.structuredContent).toMatchObject({ land_count: 36, land_estimate: { method: 'strategy' } });
      expect(result.content[0].text).toContain('requires 100 cards');
    });

  it.each(['brawl', 'standardbrawl', 'modern'])('preserves %s output', async format => {
    const input = { ...args, format };
    expect(await tool.execute({ ...input, cheap_draw_ramp_count: 10 })).toEqual(await tool.execute(input));
  });

  it.each([-1, 100, 1.5, '1', null, NaN])('rejects invalid count %s', async cheap_draw_ramp_count => {
    expect((await tool.execute({ ...args, cheap_draw_ramp_count })).isError).toBe(true);
  });

  it.each([[0, 99, 30], [10, 0, 50]])('bounds extreme estimates for average %i', async (average_cmc, cheap_draw_ramp_count, lands) => {
    const result = await tool.execute({ ...args, average_cmc, cheap_draw_ramp_count, color_requirements: 'C' });
    expect(result.structuredContent?.land_recommendations.basics).toMatchObject([{ name: 'Wastes', count: lands }]);
  });

  it('weights mainboard copies, counts overlap once and separates modal credit from playable sources', async () => {
    const cards = new Map<string, object>([
      ['Chief', { cmc: 1, oracle_text: 'Draw a card.' }],
      ['Both', { oracle_text: 'Add {R}. Draw a card.' }],
      ['Cycler', { cmc: 5, oracle_text: 'Cycling {R}' }],
      ['Plain', { cmc: 3, oracle_text: 'Draw a card.' }],
      ['Mountain', { cmc: 0, type_line: 'Basic Land — Mountain', oracle_text: '{T}: Add {R}.' }],
      ...['Rare', 'Mythic'].map(name => [name, {
        layout: 'modal_dfc', rarity: name.toLowerCase(), type_line: 'Instant // Land',
        card_faces: [{ type_line: 'Instant', oracle_text: 'Exile target creature.' },
          { type_line: 'Land', oracle_text: '{T}: Add {R}.' }],
      }] as [string, object]),
    ]);
    const client = { getCard: async ({ identifier }: { identifier: string }) => ({
      name: identifier, cmc: 2, type_line: 'Instant', rarity: 'common', prices: {}, ...cards.get(identifier),
    }) };
    const analyzer = new AnalyzeDeckCompositionTool(client as never);
    const deck_list = 'Commander\nChief\nDeck\n36 Mountain\n2 Both\nCycler\n58 Plain\nRare\nMythic\nSideboard\nBoth';
    const result = await analyzer.execute({ format: 'commander', deck_list });
    expect(result.structuredContent).toMatchObject({
      playable_land_sources: 38, land_estimate: {
        average_cmc: 187 / 63, cheap_draw_ramp_count: 3, dedicated_lands: 36, modal_land_credit: 1.12, land_count: 39,
      },
    });
    expect(result.content[0].text).toContain(result.structuredContent!.land_estimate!.explanation);
    for (const list of [deck_list.replace('36', '35'), deck_list.replace('Commander', 'Deck'), deck_list.replace('36 Mountain', '35 Mountain\nCM: Partner')]) {
      expect((await analyzer.execute({ format: 'commander', deck_list: list })).structuredContent).not.toHaveProperty('land_estimate');
    }
  });
});
