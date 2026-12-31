import { expectLog } from './helpers/expected-logs.js';
import { describe, expect, it, vi } from 'vitest';
import { SearchAlternativesTool } from '../src/tools/search-alternatives.js';
import { SearchFormatStaplesTool } from '../src/tools/search-format-staples.js';
import { FindSynergisticCardsTool } from '../src/tools/find-synergistic-cards.js';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { BuildScryfallQueryTool } from '../src/tools/build-scryfall-query.js';
import { GetCardTool } from '../src/tools/get-card.js';
import { ScryfallAPIError } from '../src/types/mcp-types.js';

function card(name: string, colors: string, oracle_text = '', usd = '1.00') {
  return {
    name, id: name, color_identity: [...colors], oracle_text, type_line: 'Enchantment', cmc: 3,
    legalities: { commander: 'legal' }, prices: { usd }, rarity: 'rare', set_name: 'Test',
  };
}

const leader = { ...card('Ingris Stingerquill', 'BR',
  'Whenever a creature you control attacks, that creature deals 1 damage to each opponent.'),
  type_line: 'Legendary Creature — Sphinx', toughness: '4' };
const arena = card('Phyrexian Arena', 'B', 'At the beginning of your upkeep, you draw a card and you lose 1 life.', '4.00');

function fixture(data: ReturnType<typeof card>[] = []) {
  const getCard = vi.fn(async ({ identifier }: { identifier: string }) => identifier === arena.name ? arena : leader);
  const searchCards = vi.fn(async ({ query }: { query: string }) => ({ data, total_cards: data.length, has_more: false, query }));
  return { getCard, searchCards };
}

describe('Commander context', () => {
  const alternatives = { target_card: arena.name, direction: 'cheaper' };
  it.each([
    [{ commander: leader.name }, ['Black', 'Red', 'Colorless']],
    [{ format: 'commander' }, ['Black', 'Colorless']],
    [{ color_identity: 'Rakdos' }, ['Black', 'Red', 'Colorless']],
    [{ commander: leader.name, color_identity: 'R' }, ['Red', 'Colorless']],
    [{ format: 'modern' }, ['Black', 'Red', 'Colorless', 'Blue', 'Green', 'Jeskai']],
  ] as const)('applies deck constraints to cheaper alternatives for %j', async (args, names) => {
    const client = fixture([['Black','B'], ['Red','R'], ['Colorless',''], ['Blue','U'], ['Green','G'], ['Jeskai','URW']]
      .map(([name, colors]) => card(name, colors, 'Draw a card.')));
    const result = await new SearchAlternativesTool(client as never).execute({ ...alternatives, ...args });
    expect(result.structuredContent?.recommendations).toEqual(names);
    if ('commander' in args) expect(client.searchCards.mock.calls[0][0].query).toContain('ci<=');
  });

  it.each([{ color_identity: 'G' }, { color_identity: 'BR invalid' }, { format: 'modern' }, { commander: ' ' }])(
    'rejects incompatible context %j before searching', async args => {
      const client = fixture();
      const result = await new SearchAlternativesTool(client as never).execute({ ...alternatives, commander: leader.name, ...args });
      expect(result.isError).toBe(true);
      expect(client.searchCards).not.toHaveBeenCalled();
    });

  it('distinguishes draw replacement effects from actual card draw', async () => {
    const client = fixture([
      card('Words of War', 'R', 'The next time you would draw a card this turn, deal damage instead.'),
      card('Draw engine', 'B', 'Whenever you draw a card, you may draw a card.'),
    ]);
    const result = await new SearchAlternativesTool(client as never).execute({ ...alternatives, commander: leader.name });
    expect(result.structuredContent?.recommendations).toEqual(['Draw engine']);
  });

  it('uses popularity and then price to break budget ties, honoring a stricter cap', async () => {
    const pool = [['A', 20, '0.01'], ['B', 1, '1.00'], ['C', 1, '0.50'], ['D', 1, '1.01']] as const;
    const client = fixture(pool.map(([name, edhrec_rank, usd]) => ({ ...card(name, 'B', 'Draw a card.', usd), edhrec_rank })));
    const result = await new SearchFormatStaplesTool(client as never).execute({
      format: 'commander', tier: 'budget', max_price: 1,
    });
    expect(result.structuredContent?.recommendations).toEqual(['C', 'B', 'A']);
  });

  it('supports colorless commanders and excludes colored cards', async () => {
    const client = fixture([card('Colorless', ''), card('Black', 'B')]);
    client.getCard.mockResolvedValue({ ...leader, color_identity: [] });
    const args = { commander: 'Colorless commander' };
    const plan = await new SuggestManaBaseTool(client as never).execute(args);
    expect(plan.structuredContent?.land_recommendations.basics[0].name).toBe('Wastes');
    const result = await new SearchFormatStaplesTool(client as never).execute(args);
    expect(result.structuredContent?.recommendations).toEqual(['Colorless']);
  });

  it('propagates failed commander lookup without opening an unconstrained search', async () => {
    const client = fixture();
    client.getCard.mockRejectedValueOnce(new ScryfallAPIError('Missing commander', 404));
    const result = await new SearchFormatStaplesTool(client as never).execute({ commander: 'Typo' });
    expect(result.isError).toBe(true);
    expect(client.searchCards).not.toHaveBeenCalled();
  });

  it('uses EDHREC candidates and prioritizes actual removal within the budget', async () => {
    const client = fixture([
      card('Barrage Ogre', 'R', 'Barrage Ogre deals 2 damage to any target.', '0.02'),
      card('Expensive', 'B', 'Destroy target creature.', '5.01'),
      card('Green', 'G', 'Destroy target creature.'),
      card('Terminate', 'BR', 'Destroy target creature.', '5.00'),
    ]);
    const result = await new SearchFormatStaplesTool(client as never).execute({
      commander: leader.name, tier: 'budget', role: 'removal',
    });
    expect(client.searchCards).toHaveBeenCalledWith(expect.objectContaining({ order: 'edhrec' }));
    const query = client.searchCards.mock.calls[0][0].query;
    for (const filter of ['otag:removal', 'usd<=5', 'id:br']) expect(query).toContain(filter);
    expect(result.structuredContent?.recommendations).toEqual(['Terminate', 'Barrage Ogre']);
  });

  it('uses attack triggers and team haste, not incidental defender or tribal matches', async () => {
    const client = fixture([
      card('Maze of Ith', '', 'Prevent all combat damage.'),
      card('Crashing Drawbridge', '', 'Defender\n{T}: Creatures you control gain haste until end of turn.'),
      card('Relentless Assault', 'R', 'After this main phase, there is an additional combat phase.'),
      card('Dragon Fodder', 'R', 'Create two 1/1 red Goblin creature tokens.'),
    ]);
    const result = await new FindSynergisticCardsTool(client as never).execute({ commander: leader.name });
    expect(result.structuredContent?.recommendations).toEqual(['Relentless Assault', 'Crashing Drawbridge', 'Dragon Fodder']);
    expect(client.getCard).toHaveBeenCalledExactlyOnceWith({ identifier: leader.name, match: 'exact' });
    for (const [{ query }] of client.searchCards.mock.calls) {
      expect(query).toContain('ci<=br');
      expect(query).not.toMatch(/defender|prevent|sphinx/i);
    }
  });

  it('infers the mana plan and rejects out-of-identity colors', async () => {
    const tool = new SuggestManaBaseTool(fixture() as never);
    const result = await tool.execute({ commander: leader.name });
    expect(result.structuredContent?.verification_query).toBe('t:land ci<=br f:commander');
    expect(result.content[0].text).toContain('/100');
    expect((await tool.execute({ commander: leader.name, color_requirements: 'U' })).isError).toBe(true);
  });

  it('counts active copies and warns before giving Commander guidelines', async () => {
    const tool = new AnalyzeDeckCompositionTool(fixture() as never);
    const args = { format: 'commander', strategy: 'aggro', deck_list: 'Commander\n1 Ingris Stingerquill\nDeck\n98 Phyrexian Arena\nSideboard\n1 Opt' };
    const result = await tool.execute(args);
    const text = result.content[0].text;
    expect(text).toContain('99/100');
    expect(text.indexOf('99/100')).toBeLessThan(text.indexOf('36–38'));
    expect(text).not.toContain('60%');
    expect(result.structuredContent?.role_counts.draw).toBe(98);
    const full = await tool.execute({ ...args, deck_list: args.deck_list.replace('98', '99') });
    expect(full.structuredContent?.warnings).toEqual([]);
  });

  it('discloses fuzzy lookups and leaves printing identifiers alone', async () => {
    const tool = new GetCardTool(fixture() as never);
    const match = await tool.execute({ identifier: 'Ingris Stingerquil' });
    expect(match.content[0].text).toContain('Fuzzy match: Ingris Stingerquil -> Ingris Stingerquill');
    expect(match.structuredContent).toMatchObject({ fuzzy: true });
    expect((await tool.execute({ identifier: 'fra/419' })).structuredContent).toMatchObject({ fuzzy: false });
  });

  it('does not send arbitrary unmatched text as search syntax', async () => {
    const client = fixture();
    await new BuildScryfallQueryTool(client as never).execute({
      natural_query: 'black creatures with unrecognizedword or usd>100', test_query: true,
    });
    expect(client.searchCards).not.toHaveBeenCalled();
  });

  it('keeps the fallback unverified if Scryfall is unavailable', async () => {
    const client = fixture();
    client.searchCards.mockRejectedValueOnce(new ScryfallAPIError('Unavailable', 503));
    const result = await new BuildScryfallQueryTool(client as never).execute({
      natural_query: 'black creatures with infect', test_query: true,
    });
    expect(result.structuredContent).toMatchObject({ status: 'partial', tested: false });
    expect(result.content[0].text).toContain('verification unavailable');
    expectLog('warn', 'Query testing failed', { operation: 'query_test' });
  });

  it('tests a grant effect without restricting the source to creatures', async () => {
    const client = fixture([arena]);
    const result = await new BuildScryfallQueryTool(client as never).execute({
      natural_query: 'Black or red cards that give creatures infect', test_query: true, format: 'commander',
    });
    expect(result.structuredContent).toMatchObject({ tested: true, total_cards: 1, status: 'partial' });
    const query = client.searchCards.mock.calls[0][0].query;
    for (const filter of ['c:b', 'c:r', 'f:commander', 'o:"gain infect"', 'o:"have infect"']) expect(query).toContain(filter);
    expect(query).not.toContain('t:creature');
    expect(result.content[0].text).toContain('Primary search returned 1');
  });
});
