import { commanderLandEstimate } from './commander-lands.js';
import {
  DualCyclePlan,
  LandRecommendation,
  ManaBaseParams,
  ManaBaseRecommendations,
} from './types.js';

const BASIC_NAMES = {
  C: 'Wastes',
  W: 'Plains',
  U: 'Island',
  B: 'Swamp',
  R: 'Mountain',
  G: 'Forest',
} as const;

function distributeCycleCounts(
  total: number,
  cycles: DualCyclePlan[],
  maxPerCycle: number
): LandRecommendation[] {
  if (total <= 0) {
    return [];
  }

  const recommendations: LandRecommendation[] = [];
  let remaining = total;

  for (let index = 0; index < cycles.length; index++) {
    const cycle = cycles[index];
    const cyclesLeft = cycles.length - index;
    const count = Math.min(maxPerCycle, Math.ceil(remaining / cyclesLeft));

    if (count > 0) {
      recommendations.push({
        name: cycle.name,
        count,
        reason: cycle.reason,
      });
      remaining -= count;
    }
  }

  if (remaining > 0) {
    recommendations.push({
      name: 'Additional dual/fixing lands',
      count: remaining,
      reason: 'Choose lands legal in your format that produce the required colors; verify individual cards with search_cards.',
    });
  }
  return recommendations;
}

type LandInputs = Pick<ManaBaseParams, 'deck_size' | 'strategy' | 'average_cmc' | 'format' | 'cheap_draw_ramp_count'>;

export function planLands(params: LandInputs) {
  const { format, deck_size, average_cmc, cheap_draw_ramp_count } = params;
  if (format === 'commander' && deck_size === 100 && average_cmc !== undefined && cheap_draw_ramp_count !== undefined) {
    return commanderLandEstimate(average_cmc, cheap_draw_ramp_count);
  }
  const land_count = strategyLandCount(params);
  const explanation = format === 'commander'
    ? 'Using the strategy estimate. The Commander formula requires 100 cards, average_cmc and cheap_draw_ramp_count.'
    : 'Using the strategy estimate.';
  return { method: 'strategy', land_count, explanation };
}

export function calculateLandCount(params: LandInputs): number {
  return planLands(params).land_count;
}

function strategyLandCount(params: LandInputs): number {
  const { deck_size, strategy, average_cmc } = params;

  const baseRatios = {
    aggro: 0.35,
    midrange: 0.4,
    control: 0.42,
    combo: 0.38,
    ramp: 0.45,
  };

  let baseCount = Math.round(deck_size * (baseRatios[strategy as keyof typeof baseRatios] ?? baseRatios.midrange));

  if (average_cmc !== undefined) {
    if (average_cmc > 4) {
      baseCount += Math.round((average_cmc - 4) * 2);
    } else if (average_cmc < 2.5) {
      baseCount -= Math.round((2.5 - average_cmc) * 2);
    }
  }

  if (params.format === 'commander' || (params.format === 'brawl' && deck_size >= 90)) {
    baseCount = Math.max(36, Math.min(40, baseCount));
  } else if (params.format === 'brawl' || params.format === 'standardbrawl') {
    baseCount = Math.max(22, Math.min(26, baseCount));
  }

  return Math.max(Math.round(deck_size * 0.3), Math.min(Math.round(deck_size * 0.5), baseCount));
}

export function calculateColorDistribution(
  params: ManaBaseParams,
  landCount: number
): Record<string, number> {
  const { color_requirements, color_intensity } = params;
  const colors = [...new Set(color_requirements.split(''))];

  // Reserve utility slots from basics, preserving the fixing allocation.
  const utility = params.special_requirements.includes('utility_lands') ? Math.round(landCount * 0.05) : 0;
  if (colors.length === 1) {
    return { [colors[0]]: landCount - utility, colorless: 0, utility };
  }

  const distribution: Record<string, number> = {};
  let totalIntensity = 0;

  for (const color of colors) {
    const intensity = color_intensity?.[color] ?? 5;
    distribution[color] = intensity;
    totalIntensity += intensity;
  }

  const reservedSlots = Math.min(Math.floor(landCount * 0.3), colors.length * 2);
  const availableSlots = landCount - reservedSlots - utility;
  const exactAllocations = colors.map((color) => {
    const ratio = distribution[color] / totalIntensity;
    const exact = availableSlots * ratio;
    return {
      color,
      exact,
      base: Math.floor(exact),
      fraction: exact - Math.floor(exact),
    };
  });

  let assignedSlots = 0;
  for (const allocation of exactAllocations) {
    distribution[allocation.color] = allocation.base;
    assignedSlots += allocation.base;
  }

  const remainingSlots = availableSlots - assignedSlots;
  exactAllocations.sort((a, b) => b.fraction - a.fraction);
  exactAllocations
    .slice(0, remainingSlots)
    .forEach((allocation) => {
      distribution[allocation.color] += 1;
    });

  distribution.dual = reservedSlots;
  distribution.utility = utility;

  return distribution;
}

function getDualCycles(format: string | undefined, budget: string): DualCyclePlan[] {
  const cycles: DualCyclePlan[] = [];
  const eternal = format === 'legacy' || format === 'vintage';
  if (eternal && (budget === 'no_limit' || budget === 'expensive')) {
    cycles.push({ name: 'Original Dual Lands', reason: 'Untapped duals with basic land types' });
  }
  if (eternal || format === 'modern') {
    cycles.push(
      { name: 'Fetchlands', reason: 'Can find lands with the right basic land types' },
      { name: 'Shocklands', reason: 'Fetchable duals' },
    );
  }
  if (format === 'pioneer') {
    cycles.push(
      { name: 'Painlands', reason: 'Immediate access' },
      { name: 'Checklands', reason: 'Untapped mid-game' },
    );
  }
  return cycles;
}

export function generateLandRecommendations(
  params: ManaBaseParams,
  colorDistribution: Record<string, number>
): ManaBaseRecommendations {
  const { format, budget, color_requirements, special_requirements } = params;
  const colors = [...new Set(color_requirements.split(''))];

  if (Object.hasOwn(colorDistribution, 'C') && !colors.includes('C')) colors.push('C');
  const recommendations: ManaBaseRecommendations = {
    basics: [],
    duals: [],
    utility: [],
    budget_alternatives: [],
  };

  for (const color of colors) {
    const count = colorDistribution[color] || 0;
    if (count > 0) {
      recommendations.basics.push({
        name: BASIC_NAMES[color as keyof typeof BASIC_NAMES],
        count,
        reason: `Primary ${color} source`,
      });
    }
  }

  const utilityCount = colorDistribution.utility || 0;
  if (utilityCount > 0 && special_requirements.includes('utility_lands')) {
    recommendations.utility.push({
      name: 'Utility Lands',
      count: utilityCount,
      reason: 'Additional value',
    });
  }

  if (colors.length > 1) {
    const dualCount = colorDistribution.dual || 0;

    if (budget === 'budget') {
      recommendations.budget_alternatives = distributeCycleCounts(
        dualCount,
        [
          {
            name: 'Taplands',
            reason: 'Budget-friendly fixing',
          },
        ],
        dualCount
      );
      return recommendations;
    }

    recommendations.duals = distributeCycleCounts(dualCount, getDualCycles(format, budget), 4);
  }

  return recommendations;
}

// Replace off-color basics with flexible slots until each source target
// is feasible. The slots still need actual lands with the right color coverage.
export function allocateSources(params: ManaBaseParams, count: number, weights: Record<string, number>,
  requirements: { colors: string; target: number }[]) {
  if (params.color_intensity) return calculateColorDistribution(params, count);
  const colors = [...params.color_requirements];
  if (weights.C && !colors.includes('C')) colors.push('C');
  const intensity = Object.fromEntries(colors.map(color => [color, weights[color] ?? 0]));
  const distribution = calculateColorDistribution({
    ...params, color_requirements: colors.join(''),
    color_intensity: colors.some(color => intensity[color]) ? intensity : undefined,
  }, count);
  if (colors.length > 1) reserveFixing(distribution, colors, requirements);
  return distribution;
}

function reserveFixing(distribution: Record<string, number>, colors: string[],
  requirements: { colors: string; target: number }[]) {
  for (const need of requirements) {
    const eligible = colors.filter(color => need.colors.includes(color));
    if (!eligible.length) continue;
    const basics = eligible.reduce((sum, color) => sum + distribution[color], 0);
    while (basics + distribution.dual < need.target) {
      const donor = colors.filter(color => !eligible.includes(color) && distribution[color] > 0)
        .sort((a, b) => distribution[b] - distribution[a])[0];
      if (!donor) break;
      distribution[donor]--;
      distribution.dual++;
    }
  }
}
