import type { ScryfallCard } from '../../types/scryfall-api.js';
import { cardOracleText, cardTypeLine } from '../../utils/card-faces.js';
import type { SynergyQuery } from './types.js';

interface Component {
  pattern: RegExp;
  query: string;
  type?: RegExp;
}

interface Interaction {
  left: Component;
  right: Component;
  reason: string;
}

const outlet = {
  pattern: /sacrifice (?:[a-z]+ ){0,5}creatures?\s*:/,
  query: 'o:"creature:" o:sacrifice',
};
const interactions: Interaction[] = [
  {
    left: { pattern: /whenever you gain life, [^.\n]*loses? (?:that much|\d+) life/, query: '(o:"whenever you gain life" o:lose)' },
    right: { pattern: /whenever an opponent loses life, you gain (?:that much|\d+) life/, query: 'o:"whenever an opponent loses life"' },
    reason: 'Life gain and opposing life loss can trigger each other. Check the starting event, targets and once-per-turn limits.',
  },
  {
    left: outlet,
    right: {
      type: /creature/i,
      pattern: /\b(?:persist|undying)\b|return (?:this (?:card|creature)|it) from your graveyard to the battlefield/,
      query: 't:creature (keyword:persist OR keyword:undying OR o:"from your graveyard to the battlefield")',
    },
    reason: 'Sacrifice a creature and bring it back. Repeating this may require counter removal, mana or another payoff.',
  },
  {
    left: outlet,
    right: { pattern: /whenever [^.\n]*dies, [^.\n]*create [^.\n]*creature token/, query: '(o:dies o:create o:"creature token")' },
    reason: 'A death trigger can replace sacrificed creatures. Check whether tokens qualify and whether the outlet costs mana.',
  },
  {
    left: { pattern: /\{t\}: add /, query: 'o:"{T}: Add"' },
    right: {
      type: /artifact|creature|enchantment|land/i,
      pattern: /: untap (?:another |target |enchanted |equipped )[^.\n]*(?:permanent|artifact|creature|land)/,
      query: 'o:": Untap" (o:permanent OR o:artifact OR o:creature OR o:land)',
    },
    reason: 'Untapping a mana source can repay activation costs. Check target types, repeatability and net mana per activation.',
  },
  {
    left: { pattern: /(?:library (?:has|with) no cards|no cards in your library|number of cards in your library)[^.\n]*win the game/, query: '(o:library o:"win the game")' },
    right: { pattern: /exile (?:your library|all cards (?:from|in) your library)|exile cards from the top of your library until/, query: '(o:exile o:"your library")' },
    reason: 'Depleting your library may enable a win condition. Check the required draw or trigger and the order of resolution.',
  },
];

function matches(card: ScryfallCard, component: Component): boolean {
  if (component.type && !component.type.test(cardTypeLine(card))) return false;
  return component.pattern.test(cardOracleText(card).toLowerCase());
}

export function comboQueries(focus: ScryfallCard, base: string): SynergyQuery[] {
  const queries: SynergyQuery[] = [];
  for (const { left, right, reason } of interactions) {
    for (const [source, partner] of [[left, right], [right, left]]) {
      if (!matches(focus, source)) continue;
      queries.push({
        query: base + partner.query,
        layer: 'semantic',
        matchesPartner: card => matches(card, partner),
        reason,
      });
    }
  }
  return queries;
}
