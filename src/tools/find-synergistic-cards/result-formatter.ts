import { ScryfallCard, ScryfallSearchResponse } from '../../types/scryfall-api.js';
import { cardManaCost, cardOracleText, cardTypeLine } from '../../utils/card-faces.js';
import { additionalCombat, additionalUpkeep } from './query-builder.js';
import { SynergyCard } from './types.js';

function generateSynergyExplanation(card: SynergyCard, focusOracle: string, cardOracle: string): string {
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

  if (prices.usd) {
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

  const resultsByLayer = {
    semantic: [] as SynergyCard[],
    exact: [] as SynergyCard[],
    thematic: [] as SynergyCard[],
  };

  for (const card of searchResponse.data as SynergyCard[]) {
    const layer = card._synergy_layer ?? 'thematic';
    resultsByLayer[layer].push(card);
  }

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

export function prioritizeResultsByLayer(results: SynergyCard[]): SynergyCard[] {
  const layerPriority = { semantic: 3, exact: 2, thematic: 1 };

  return results.sort((a, b) => {
    const aPriority = layerPriority[a._synergy_layer as keyof typeof layerPriority] || 0;
    const bPriority = layerPriority[b._synergy_layer as keyof typeof layerPriority] || 0;

    if (aPriority !== bPriority) {
      return bPriority - aPriority;
    }

    return (a.edhrec_rank || 999999) - (b.edhrec_rank || 999999);
  });
}
