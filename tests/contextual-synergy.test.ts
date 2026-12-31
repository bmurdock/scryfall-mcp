import { expect, it } from 'vitest';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { FindSynergisticCardsTool } from '../src/tools/find-synergistic-cards.js';
import type { ScryfallCard } from '../src/types/scryfall-api.js';
import { cardRoles } from '../src/utils/card-roles.js';

function card(name: string, oracle_text: string, type_line = 'Enchantment') {
  return { name, id: name, oracle_text, type_line, cmc: 2, prices: {}, rarity: 'common',
    legalities: { commander: 'legal' }, color_identity: [] } as unknown as ScryfallCard;
}

it.each([
  ['Return target nonland permanent to its owner’s hand.', 'bounce'],
  ['Destroy up to one target nonblack creature.', 'targeted removal'],
  ['Exile target player’s graveyard.', 'graveyard hate'],
  ['Cards in graveyards can’t enter the battlefield.', 'graveyard hate'],
  ['Creatures you control phase out.', 'protection'],
  ['Permanents you control gain flying and indestructible.', 'protection'],
  ['Return target artifact card from your graveyard to your hand.', 'recursion'],
  ['Target creature gets -3/-3 until end of turn.', 'targeted removal'],
  ['Creatures you control gain hexproof and indestructible until end of turn.', 'protection'],
  ['Target creature you control phases out.', 'protection'],
  ['You may cast creature spells from your graveyard.', 'recursion'],
  ['Exile all cards from all graveyards.', 'graveyard hate'],
  ['Exile target card from a graveyard.', 'graveyard hate'],
  ['Creatures you control get +3/+3 and gain trample until end of turn.', 'finisher'],
  ['{T}: Draw a card.', 'repeatable engine'],
  ['Sacrifice another creature: Scry 1.', 'sacrifice outlet'],
])('recognizes %s', (text, role) => expect(cardRoles(card('Source', text))).toContain(role));

it.each([
  ['Exile target creature spell.', 'targeted removal'],
  ['Exile target creature card from a graveyard.', 'targeted removal'],
  ['Whenever you gain life, draw a card.', 'life gain'],
  ['Whenever you create a token, you lose 1 life.', 'token creation'],
  ['Whenever you draw a card, you lose 1 life.', 'card draw'],
  ['At the beginning of your upkeep, target opponent draws a card.', 'repeatable engine'],
  ['{T}, Sacrifice this artifact: Draw a card.', 'repeatable engine'],
  ['Exile a card from your graveyard: Draw a card.', 'graveyard hate'],
  ['Return target creature card from your graveyard to your hand.', 'bounce'],
  ['Whenever you cast a spell, you lose 1 life.', 'repeatable engine'],
])('rejects misleading role from %s', (text, role) => expect(cardRoles(card('Source', text))).not.toContain(role));

async function analyze(cards: ScryfallCard[], deck_list: string) {
  const getCard = async ({ identifier }: { identifier: string }) => cards.find(c => c.name === identifier);
  const result = await new AnalyzeDeckCompositionTool({ getCard } as never).execute({ deck_list });
  expect(result.isError).toBeUndefined();
  return result.structuredContent!;
}

it('links distinct active partners in both directions and counts interaction copies once', async () => {
  const cards = [
    card('Maker', 'Create two 1/1 white Soldier creature tokens.'),
    card('Payoff', 'Whenever another creature enters under your control, draw a card.'),
    card('Control', 'Counter target spell. Exile target card from a graveyard.', 'Instant'),
    card('Spare', 'Create a 1/1 white Soldier creature token.'),
  ];
  const report = await analyze(cards, '3 Maker\nPayoff\n2 Control\nSideboard\nSpare');
  expect(report.role_counts).toMatchObject({ interaction: 2, graveyard_hate: 2, engines: 1 });
  expect(report.synergy).toMatchObject({ linked: 2, distinct: 3 });
  expect(report.synergy.cards).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Maker', partners: ['Payoff'] }),
    expect.objectContaining({ name: 'Payoff', partners: ['Maker'] }),
  ]));
});

it('does not reward self triggers, opponent benefits, costs or unsupported drawbacks', async () => {
  const cards = [
    card('Self', 'Whenever you gain life, you gain 1 life.'),
    card('Cost', 'Pay 2 life: Scry 1.'),
    card('Penalty', 'Whenever you gain life, you lose 1 life.'),
    card('Gift', 'Target opponent gains 3 life.'),
  ];
  const report = await analyze(cards, '2 Self\nCost\nPenalty\nGift');
  expect(report.synergy.linked).toBe(0);
});

it('ranks a genuine enabler above a popular drawback or another payoff before truncation', async () => {
  const focus = card('Reward', 'Whenever you draw a card, you gain 1 life.');
  const data = [card('Pain', 'Whenever you draw a card, you lose 1 life.'),
    card('Duplicate', 'Whenever you draw a card, scry 1.'), card('Supply', 'Draw two cards.', 'Instant')];
  const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards: async () => ({ data }) } as never);
  const result = await tool.execute({ focus_card: focus.name, format: 'commander', limit: 1 });
  expect(result.structuredContent?.recommendations).toEqual(['Supply']);
  expect(result.structuredContent?.cards[0].evidence).toContain('draw');
});

it('connects death triggers, creature sacrifice costs and recursion without counting costs as rewards', async () => {
  const cards = [
    card('Artist', 'Whenever this creature or another creature dies, target player loses 1 life and you gain 1 life.'),
    card('Outlet', 'Sacrifice a creature: Scry 1.'),
    card('Recur', 'Put target creature card from a graveyard onto the battlefield under your control. You lose life equal to its mana value.', 'Sorcery'),
    card('Mill', 'Mill three cards.', 'Instant'),
  ];
  const report = await analyze(cards, 'Artist\nOutlet\nRecur\nMill');
  expect(report.role_counts.recursion).toBe(1);
  expect(report.synergy.cards).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Artist', partners: ['Outlet'] }),
    expect.objectContaining({ name: 'Outlet', cautions: ['creature sacrifice cost'] }),
    expect.objectContaining({ name: 'Recur', partners: ['Mill'], cautions: ['life loss'] }),
  ]));
});

it('counts one partner across multiple mechanics and excludes opponent-only triggers', async () => {
  const cards = [
    card('Supplier', 'Draw a card. You gain 1 life.'),
    card('Receiver', 'Whenever you draw a card, scry 1.\nWhenever you gain life, draw a card.'),
    card('Opponent', 'Whenever an opponent draws a card, you lose 1 life.'),
  ];
  const report = await analyze(cards, 'Supplier\nReceiver\nOpponent');
  expect(report.synergy.linked).toBe(2);
  expect(report.synergy.cards.find(row => row.name === 'Receiver')).toMatchObject({
    partners: ['Supplier'], reasons: expect.arrayContaining(['life gain sources (1 distinct)', 'draw effects (1 distinct)']),
  });
});

it('keeps prowess support independent of deck quantities, editions and spell popularity', async () => {
  const spells = ['Spell', 'Reprint'].map(name => ({ ...card(name, 'Scry 1.', 'Instant'), oracle_id: 'same' }));
  const report = await analyze([...spells, card('Monk', 'Prowess', 'Creature')], '2 Spell\n2 Reprint\n4 Monk');
  expect(report.synergy).toMatchObject({ linked: 2, distinct: 2 });
  expect(report.synergy.cards.map(row => row.partners.length)).toEqual([1, 1]);
  expect(report.synergy.cards[0]).not.toHaveProperty('score');
});

it('links sacrifice triggers while reporting numeric life costs and losses', async () => {
  const cards = [
    card('Reward', 'Whenever you sacrifice a permanent, draw a card and you lose 1 life.'),
    card('Outlet', 'Pay 2 life, Sacrifice a creature: Scry 1.'),
  ];
  const report = await analyze(cards, 'Reward\nOutlet');
  expect(report.synergy.cards).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'Reward', partners: ['Outlet'], cautions: ['life loss'] }),
    expect.objectContaining({ name: 'Outlet', cautions: ['creature sacrifice cost', 'life payment'] }),
  ]));
});

it('does not count a modal land back as spell ramp', async () => {
  const spell = { ...card('Bala Ged Recovery // Bala Ged Sanctuary', ''), layout: 'modal_dfc',
    card_faces: [
      { type_line: 'Sorcery', oracle_text: 'Return target card from your graveyard to your hand.' },
      { type_line: 'Land', oracle_text: '{T}: Add {G}.' },
    ] };
  const result = await new AnalyzeDeckCompositionTool({ getCard: async () => spell } as never)
    .execute({ deck_list: '2 Bala Ged Recovery' });
  expect(result.structuredContent).toMatchObject({
    playable_land_sources: 2, role_counts: { ramp: 0, recursion: 2 }, mana_curve: { 2: 2 },
  });
});
