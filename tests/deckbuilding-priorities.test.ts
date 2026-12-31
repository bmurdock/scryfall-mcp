import { describe, expect, it, vi } from 'vitest';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { FindSynergisticCardsTool } from '../src/tools/find-synergistic-cards.js';
import { SearchAlternativesTool } from '../src/tools/search-alternatives.js';
import { SearchFormatStaplesTool } from '../src/tools/search-format-staples.js';
import { ScryfallAPIError } from '../src/types/mcp-types.js';
import type { ScryfallClient } from '../src/services/scryfall-client.js';

function card(name: string, oracle_text: string, cmc = 2, type_line = 'Instant') {
  return {
    id: name, name, type_line, oracle_text, cmc, color_identity: ['B'], rarity: 'common',
    prices: { usd: '1.00' }, legalities: { modern: 'legal', commander: 'legal' }, set_name: 'Test',
  };
}
function fixture(focus: ReturnType<typeof card>, data: ReturnType<typeof card>[]) {
  const searchCards = vi.fn(async (_params: { query: string; order: string }) => ({
    data, total_cards: data.length, has_more: false,
  }));
  const client = { getCard: async () => focus, searchCards } as unknown as ScryfallClient;
  return { client, searchCards };
}

describe('complementary combo searches', () => {
  const drain = card('Drain', 'Whenever you gain life, target opponent loses that much life.');
  const gain = card('Gain', 'Whenever an opponent loses life, you gain that much life.');
  const outlet = card('Outlet', 'Sacrifice a creature: Scry 1.', 1, 'Creature');
  const returns = card('Returns', 'Undying', 2, 'Creature');
  const tokens = card('Tokens', 'Whenever another creature dies, create a 1/1 creature token.');
  const mana = card('Mana', '{T}: Add {C}{C}{C}.', 2, 'Artifact');
  const untap = card('Untap', '{2}: Untap target artifact.', 2, 'Artifact');
  const empty = card('Empty', 'Exile your library.');
  const win = card('Win', 'If you would draw a card while your library has no cards in it, you win the game.');

  it.each([
    [drain, gain], [gain, drain], [outlet, returns], [returns, outlet], [tokens, outlet],
    [outlet, tokens], [mana, untap], [untap, mana], [empty, win], [win, empty],
  ])('checks complementary roles in pair %#', async (focus, partner) => {
    const wrong = card('One shot', 'Return target creature card from your graveyard to the battlefield.', 3, 'Sorcery');
    const { client, searchCards } = fixture(focus, [wrong, partner]);
    const result = await new FindSynergisticCardsTool(client).execute({
      focus_card: focus.name, format: 'commander', synergy_type: 'combo', max_cmc: 4, include_lands: false,
    });
    const text = result.content[0].text;
    expect(text).toContain('Unverified combo candidates');
    expect(text).toContain('• **' + partner.name + '**');
    expect(text).not.toContain('One shot');
    for (const [args] of searchCards.mock.calls) expect(args.query).toContain('legal:commander cmc<=4 -t:land ci<=b');
  });

  it.each([true, false])('does not return unrelated theme matches when unsupported (resolved %s)', async found => {
    const { client, searchCards } = fixture(card('Unrelated', 'Flying'), []);
    if (!found) vi.spyOn(client, 'getCard').mockRejectedValue(new ScryfallAPIError('missing', 404));
    const r = await new FindSynergisticCardsTool(client).execute({ focus_card: 'Unrelated', synergy_type: 'combo' });
    expect(r.content[0].text).toContain('No supported combo pattern');
    expect(searchCards).not.toHaveBeenCalled();
  });
});

describe('functional alternatives', () => {
  const target = card('Target', 'Counter target spell. Draw a card.');
  const draw = card('Draw only', 'Draw a card.');
  const counter = card('Counter only', 'Counter target creature spell.');
  const both = card('Both', 'Counter target spell unless its controller pays {2}. Draw a card.');
  it('checks the primary role and prefers matching secondary effects before applying limit', async () => {
    const { client, searchCards } = fixture(target, [draw, counter, both]);
    const r = await new SearchAlternativesTool(client).execute({ target_card: target.name, direction: 'similar', limit: 1 });
    expect(searchCards.mock.calls[0][0].query).toContain('o:"counter target"');
    expect(r.content[0].text).toContain('Required Oracle role: counterspell');
    expect(r.content[0].text).toContain('**Both**');
    expect(r.content[0].text).not.toMatch(/Draw only|Counter only/);
  });
  it('keeps price bounds after role filtering', async () => {
    const { client } = fixture(target, [draw, both, { ...counter, prices: { usd: '0.25' } }]);
    const r = await new SearchAlternativesTool(client).execute({ target_card: target.name, direction: 'cheaper' });
    expect(r.content[0].text).toContain('**Counter only**');
    expect(r.content[0].text).not.toContain('**Both**');
  });
  it.each([
    ['cheaper', undefined, false],
    ['upgrade', undefined, false],
    ['similar', 3, false],
    ['similar', undefined, true],
  ] as const)('handles unpriced candidates for %s with cap %s', async (direction, max_price, included) => {
    const { client } = fixture(target, [{ ...counter, prices: { usd: '' } }]);
    const r = await new SearchAlternativesTool(client).execute({ target_card: target.name, direction, max_price });
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text.includes('**Counter only**')).toBe(included);
  });

  it('supports opting out and labels unknown roles', async () => {
    const { client } = fixture(target, [draw]);
    const r = await new SearchAlternativesTool(client).execute({ target_card: target.name, direction: 'similar', preserve_function: false });
    expect(r.content[0].text).toContain('**Draw only**');
    const unknown = fixture(card('Unknown', 'Vigilance'), [draw]);
    const fallback = await new SearchAlternativesTool(unknown.client).execute({ target_card: 'Unknown', direction: 'similar' });
    expect(fallback.content[0].text).toContain('No recognized role');
  });
});

describe('staple ranking', () => {
  const cheap = { ...card('Efficient', 'Destroy target creature.', 1), prices: { usd: '0.10' } };
  const flexible = card('Flexible', 'Destroy target creature. Draw a card.', 3);
  it.each([['top', 'Flexible'], ['competitive', 'Efficient']])('applies %s without a price floor', async (tier, first) => {
    const { client, searchCards } = fixture(cheap, [card('Off role', 'Draw a card.', 0), flexible, cheap]);
    const r = await new SearchFormatStaplesTool(client).execute({ format: 'modern', role: 'removal', tier, max_price: 3, limit: 1 });
    const args = searchCards.mock.calls[0][0];
    expect(args.order).not.toBe('edhrec');
    expect(args.query).not.toContain('usd>=');
    expect(args.query).toContain('usd<=3');
    expect(r.content[0].text).toContain('1. **' + first + '**');
    expect(r.content[0].text).not.toContain('2. **');
  });
  it.each([['commander', 'edhrec'], ['brawl', 'released'], ['standard', 'released']])('uses the intended sample for %s', async (format, order) => {
    const { client, searchCards } = fixture(cheap, []);
    await new SearchFormatStaplesTool(client).execute({ format, tier: 'top' });
    expect(searchCards.mock.calls[0][0].order).toBe(order);
  });
});

it('ranks a supported common payoff above unrelated mythics and explains the support', async () => {
  const cards = [
    { ...card('Vanilla', 'Flying', 5, 'Creature'), rarity: 'mythic' },
    card('Payoff', 'Whenever you gain life, draw a card.', 2, 'Creature'),
    card('Source', 'You gain 3 life.'),
    card('Lifelinker', 'Lifelink', 1, 'Creature'),
  ];
  const client = { getCard: async ({ identifier }: { identifier: string }) => cards.find(c => c.name === identifier) };
  const result = await new AnalyzeDeckCompositionTool(client as unknown as ScryfallClient).execute({
    deck_list: cards.map(c => c.name).join('\n'),
  });
  const keys = result.content[0].text.split('**Key Cards:**')[1];
  expect(keys.trim()).toMatch(/^• Payoff — life gain sources \(2 distinct\)/);
  expect(keys).not.toContain('Vanilla');
});

it('rejects removal that cannot hit the same permanent type', async () => {
  const { client } = fixture(card('Target', 'Exile target creature.'), [
    card('Disjoint', 'Destroy target artifact.'),
    card('Flexible', 'Destroy target nonland permanent.'),
    card('Unrelated', 'Draw two cards.'),
  ]);
  const r = await new SearchAlternativesTool(client).execute({ target_card: 'Target', direction: 'similar' });
  expect(r.content[0].text).toContain('**Flexible**');
  expect(r.content[0].text).not.toMatch(/Disjoint|Unrelated/);
});

it('puts the declared commander first and ignores sideboard payoffs', async () => {
  const client = {
    getCard: async ({ identifier }: { identifier: string }) =>
      card(identifier, identifier === 'Leader' ? 'Vigilance' : 'You win the game.', 3, 'Creature'),
  };
  const r = await new AnalyzeDeckCompositionTool(client as unknown as ScryfallClient).execute({
    deck_list: 'Commander\nLeader\nDeck\nWinner\nSideboard\nOther', format: 'commander',
  });
  const keys = r.content[0].text.split('**Key Cards:**')[1];
  expect(keys.trim()).toMatch(/^• Leader — listed commander/);
  expect(keys).toContain('Winner — win condition');
  expect(keys).not.toContain('Other');
});
