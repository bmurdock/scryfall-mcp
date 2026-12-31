import type { ScryfallCard } from '../types/scryfall-api.js';
import { priceObservation } from '../services/card-lookup.js';
import { cardManaCost, cardManaValue, cardOracleText, cardTypeLine } from './card-faces.js';
import { functionalRoles } from './card-roles.js';
import { formatPrinting } from './formatters.js';

export function deckCard(card: ScryfallCard) {
  return {
    ...formatPrinting(card), game_changer: card.game_changer,
    type_line: cardTypeLine(card), mana_value: cardManaValue(card), mana_cost: cardManaCost(card),
    color_identity: card.color_identity ?? [], roles: functionalRoles(card), oracle_text: cardOracleText(card),
    prices: priceObservation(card).expired ? {} : card.prices,
  };
}

export function fuzzyWarnings(matches: { requestedName: string; resolvedName: string }[]) {
  return matches.map(match => 'Fuzzy match: ' + match.requestedName + ' -> ' + match.resolvedName);
}
