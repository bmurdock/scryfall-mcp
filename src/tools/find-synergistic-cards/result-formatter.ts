import { priceObservation } from '../../services/card-lookup.js';
import { ScryfallCard, ScryfallSearchResponse } from '../../types/scryfall-api.js';
import { cardManaCost, cardOracleText, cardTypeLine } from '../../utils/card-faces.js';
import { additionalCombat, additionalUpkeep } from './query-builder.js';
import { SynergyCard } from './types.js';

export function generateSynergyExplanation(card: SynergyCard, focusOracle: string, cardOracle: string): string {
  if (card._combo_reason) return card._combo_reason;
  if (card._fit_reason) return card._fit_reason;
  if (additionalUpkeep.test(focusOracle) && cardOracle.includes('beginning of your upkeep')) {
    return 'This trigger can repeat during additional upkeep steps, including any costs or drawbacks.';
  }
  if (focusOracle.includes('beginning of your upkeep') && additionalUpkeep.test(cardOracle)) {
    return 'Additional upkeep steps may repeat the focus card’s upkeep trigger. Check the conditions and costs.';
  }
  if (focusOracle.includes('end the turn') && cardOracle.includes('at the beginning of the next end step')) {
    return 'Check the timing of this delayed end-step trigger against the turn-ending effect.';
  }
  if (additionalCombat.test(focusOracle) && /attacks|combat damage/.test(cardOracle)) {
    return 'An additional combat phase can offer another attack or combat damage opportunity.';
  }
  if (/instant|sorcery/.test(focusOracle) && /prowess|magecraft|whenever you cast/.test(cardOracle)) {
    return 'Triggers from spell casting may apply. Check which spells qualify.';
  }
  if (card._synergy_layer === 'semantic') return 'Potential interaction based on Oracle text';
  if (card._synergy_layer === 'exact') return 'Mechanical synergy match';
  return 'Thematic support card';
}

function formatCardWithSynergyExplanation(card: SynergyCard, focusOracle: string): string {
  const name = card.name;
  const manaCost = cardManaCost(card);
  const typeLine = cardTypeLine(card);
  const oracleText = cardOracleText(card);
  const prices = card.prices || {};

  let output = `• **${name}** ${manaCost}\n`;
  output += `  ${typeLine}\n`;

  const explanation = generateSynergyExplanation(card, focusOracle, oracleText.toLowerCase());
  output += `  💡 *${explanation}*\n`;
  if (card._synergy_query) output += '  Search: `' + card._synergy_query + '`\n';

  if (oracleText.length > 120) {
    output += `  ${oracleText.substring(0, 120)}...\n`;
  } else if (oracleText) {
    output += `  ${oracleText}\n`;
  }

  if (prices.usd && !priceObservation(card).expired) {
    output += `  💰 $${prices.usd}\n`;
  }

  output += '\n';
  return output;
}

export function formatResultsWithSynergyExplanations(
  searchResponse: ScryfallSearchResponse,
  focusCard: ScryfallCard | null
): string {
  const focusOracle = focusCard ? cardOracleText(focusCard).toLowerCase() : '';
  let output = 'These are search candidates. Check both cards’ conditions, timing, and drawbacks.\n\n';

  const resultsByLayer = groupByLayer(searchResponse.data as SynergyCard[]);

  if (resultsByLayer.semantic.length > 0) {
    output += '**🎯 Strategic Synergies:**\n';
    for (const card of resultsByLayer.semantic) {
      output += formatCardWithSynergyExplanation(card, focusOracle);
    }
    output += '\n';
  }

  if (resultsByLayer.exact.length > 0) {
    output += '**⚡ Mechanical Synergies:**\n';
    for (const card of resultsByLayer.exact) {
      output += formatCardWithSynergyExplanation(card, focusOracle);
    }
    output += '\n';
  }

  if (resultsByLayer.thematic.length > 0) {
    output += '**🌟 Thematic Support:**\n';
    for (const card of resultsByLayer.thematic) {
      output += formatCardWithSynergyExplanation(card, focusOracle);
    }
  }

  return output;
}

// Take one card per distinct search before taking second choices. Within
// each round keep the query priority and Scryfall order from the search.
export function diversifyResults(results: SynergyCard[], limit: number): SynergyCard[] {
  const groups = new Map<string, SynergyCard[]>();
  for (const card of results) {
    const key = card._synergy_query ?? '';
    const group = groups.get(key) ?? [];
    group.push(card);
    groups.set(key, group);
  }
  const selected: SynergyCard[] = [];
  const rounds = Math.max(0, ...Array.from(groups.values(), group => group.length));
  for (let round = 0; round < rounds; round++) {
    for (const group of groups.values()) {
      if (selected.length >= limit) return selected;
      if (group[round]) selected.push(group[round]);
    }
  }
  return selected;
}

export function groupByLayer(cards: SynergyCard[]) {
  const resultsByLayer = {
    semantic: [] as SynergyCard[],
    exact: [] as SynergyCard[],
    thematic: [] as SynergyCard[],
  };

  for (const card of cards) {
    const layer = card._synergy_layer ?? 'thematic';
    resultsByLayer[layer].push(card);
  }

  return resultsByLayer;
}
