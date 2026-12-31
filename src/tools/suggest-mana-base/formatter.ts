import { type SourceReport, sourceSummary } from './sources.js';
import {
  ManaBaseParams,
  ManaBaseRecommendations,
} from './types.js';

const COLOR_NAMES: Record<string, string> = {
  W: 'White',
  U: 'Blue',
  B: 'Black',
  R: 'Red',
  G: 'Green',
  C: 'Colorless',
};

export function formatManaBaseResponse(
  params: ManaBaseParams,
  landCount: number,
  colorDistribution: Record<string, number>,
  recommendations: ManaBaseRecommendations,
  advice = manaAdvice(params)
): string {
  let response = `**Mana Base Suggestion**\n\n`;

  response += `🎯 **Overview:**\n`;
  response += `• Colors: ${params.color_requirements}\n`;
  response += `• Strategy: ${params.strategy}\n`;
  response += `• Total Lands: ${landCount}/${params.deck_size}\n`;
  if (params.format) {
    response += `• Format: ${params.format}\n`;
  }
  response += `• Budget: ${params.budget}\n\n`;

  response += `📊 **Land Distribution:**\n`;
  for (const [color, count] of Object.entries(colorDistribution)) {
    if (count > 0 && color !== 'dual' && color !== 'utility') {
      response += `• ${COLOR_NAMES[color] || color}: ${count} lands\n`;
    }
  }
  if (colorDistribution.dual) {
    response += `• Dual/Fixing: ${colorDistribution.dual} lands\n`;
  }
  if (colorDistribution.utility) {
    response += `• Utility: ${colorDistribution.utility} lands\n`;
  }
  response += '\n';

  response = appendRecommendationGroup(response, recommendations.basics, '🏔️ **Basic Lands:**', false);
  response = appendRecommendationGroup(response, recommendations.duals, '🌈 **Dual Lands:**', true);
  response = appendRecommendationGroup(response, recommendations.utility, '🛠️ **Utility Lands:**', true);
  response = appendRecommendationGroup(response, recommendations.budget_alternatives, '💰 **Budget Alternatives:**', true);

  response += `💡 **Additional Tips:**\n`;
  const { landQuery, tips } = advice;
  response += `• These counts and cycles are estimates. Check individual lands with search_cards using \`${landQuery}\`.\n`;

  for (const tip of tips) response += '• ' + tip + '\n';

  return response;
}

function appendRecommendationGroup(
  response: string,
  recommendations: ManaBaseRecommendations['basics'],
  heading: string,
  includeReasoning = false
): string {
  if (recommendations.length === 0) {
    return response;
  }

  response += `${heading}\n`;
  for (const recommendation of recommendations) {
    response += `• ${recommendation.count}x ${recommendation.name}\n`;
    if (recommendation.usd !== undefined) {
      const { usd, set, collector_number, scryfall_uri, price_fetched_at } = recommendation;
      response += `  $${usd.toFixed(2)} each · [${set?.toUpperCase()} #${collector_number}](${scryfall_uri})`;
      if (price_fetched_at) response += ' · retrieved ' + price_fetched_at;
      response += '\n';
    }
    if (includeReasoning || recommendation.unfilled) {
      response += `  💡 *${recommendation.reason}*\n`;
    }
  }
  response += '\n';

  return response;
}

export function manaAdvice(params: ManaBaseParams) {
  const formatFilter = params.format ? ` f:${params.format}` : '';
  const landQuery = `t:land ci<=${params.color_requirements.toLowerCase()}${formatFilter}`;
  const tips: string[] = [];
  if (params.strategy === 'aggro') {
    tips.push('Prioritize lands that enter untapped', 'Consider fewer utility lands for speed');
  } else if (params.strategy === 'control') {
    tips.push('Include more utility lands for late game', 'Consider lands with card selection');
  } else if (params.strategy === 'combo') {
    tips.push('Focus on consistency over speed', 'Include tutoring lands if available');
  }

  if (params.color_requirements.length > 2) {
    tips.push('Three+ color decks need excellent mana fixing');
    if (params.color_requirements.includes('G')) tips.push('Consider green ramp spells for color fixing');
  }

  return { landQuery, tips };
}

export function sourceAdvice(params: ManaBaseParams, report: SourceReport, landCount: number) {
  const tips: string[] = [];
  const outside = Object.keys(report.pip_counts).filter(color => color !== 'C' && !params.color_requirements.includes(color));
  if (outside.length) tips.push('Pips outside the selected colors: ' + outside.join(', ') + '. Check deck identity.');
  if (report.requirements.some(row => row.target > landCount)) {
    tips.push('Some 90% source targets exceed the dedicated land count. Consider later casting turns or more sources.');
  }
  tips.push(params.color_intensity
    ? 'Manual color_intensity overrides automatic allocation.'
    : 'Basic weights use pips × (1 + 1/turn). Choose fixing to meet the listed targets. Verify untapped access.');
  if (params.budget === 'budget' && report.requirements.some(row => row.turn === 1)) {
    tips.push('Taplands cannot meet turn-one targets. Use untapped fixing where needed.');
  }
  return [...tips, ...sourceSummary(report)];
}
