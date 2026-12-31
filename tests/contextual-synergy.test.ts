import { expect, it } from 'vitest';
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

it('ranks a genuine enabler above a popular drawback or another payoff before truncation', async () => {
  const focus = card('Reward', 'Whenever you draw a card, you gain 1 life.');
  const data = [card('Pain', 'Whenever you draw a card, you lose 1 life.'),
    card('Duplicate', 'Whenever you draw a card, scry 1.'), card('Supply', 'Draw two cards.', 'Instant')];
  const tool = new FindSynergisticCardsTool({ getCard: async () => focus, searchCards: async () => ({ data }) } as never);
  const result = await tool.execute({ focus_card: focus.name, format: 'commander', limit: 1 });
  expect(result.structuredContent?.recommendations).toEqual(['Supply']);
  expect(result.structuredContent?.cards[0].evidence).toContain('draw');
});
