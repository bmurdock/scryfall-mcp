import { nameLands, validateLandOptions } from './suggest-mana-base/named-lands.js';
import { MAX_DECK_LIST_BYTES } from './deck-list.js';
import { manaDeck, validateManaList } from './suggest-mana-base/deck.js';
import { currentRequestSignal } from '../services/request-context.js';
import type { ScryfallClient } from '../services/scryfall-client.js';
import { commanderContext, commanderInput } from '../utils/commander.js';
import { manaOutput } from '../types/tool-outputs.js';
import { defaultDeckSize } from '../utils/deck-size.js';
import { validateCount } from '../utils/validators.js';
import { ValidationError } from '../types/mcp-types.js';
import { formatManaBaseResponse, manaAdvice, sourceAdvice } from './suggest-mana-base/formatter.js';
import {
  allocateSources,
  calculateColorDistribution,
  planLands,
  generateLandRecommendations
} from './suggest-mana-base/planner.js';
import {
  ManaBaseParams,
  SuggestManaBaseInput
} from './suggest-mana-base/types.js';
import {
  normalizeLowercaseString,
  normalizeStringArray,
  normalizeTrimmedString
} from '../utils/input-normalization.js';

const MANA_BASE_FORMATS = ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer', 'brawl', 'standardbrawl'];

/**
 * MCP Tool for suggesting mana base composition and land recommendations
 */
export class SuggestManaBaseTool {
  readonly outputSchema = manaOutput;
  readonly name = 'suggest_mana_base';
  readonly description = 'Plan lands and fixing. A Commander deck_list adds source targets and on-curve mana probabilities.';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      commander: commanderInput,
      deck_list: {
        type: 'string', maxLength: MAX_DECK_LIST_BYTES,
        description: 'Partial or complete list for a 100-card Commander plan. Mark commanders or supply colors. Use exact names or printings. Casting odds require a full library.'
      },
      color_requirements: {
        type: 'string',
        description: 'Color requirements (e.g., WU, RBG, WUBRG or C for colorless)'
      },
      deck_size: {
        type: 'integer',
        minimum: 40,
        maximum: 250,
        description: 'Target deck size. Defaults to 100 for Commander and Brawl and 60 for other formats. With deck_list, use 100 and Commander only.'
      },
      format: {
        type: 'string',
        enum: MANA_BASE_FORMATS,
        description: 'Format to suggest lands for'
      },
      strategy: {
        type: 'string',
        enum: ['aggro', 'midrange', 'control', 'combo', 'ramp'],
        default: 'midrange',
        description: 'Deck strategy archetype'
      },
      average_cmc: {
        type: 'number',
        minimum: 0,
        maximum: 10,
        description: 'Average mana value of nonlands. For Commander exclude the commander and use spell fronts.'
      },
      cheap_draw_ramp_count: {
        type: 'integer', minimum: 0, maximum: 99,
        description: 'For 100-card Commander with average_cmc, count mainboard draw/ramp spells costing ≤2 or one-mana cyclers once per copy.'
      },
      named_lands: {
        type: 'boolean', default: false,
        description: 'Opt in to Scryfall searches for priced paper Commander lands. Defaults to category advice only.'
      },
      max_price: {
        type: 'number', minimum: 0,
        description: 'Optional lower USD ceiling per Commander land. Requires named_lands: true.'
      },
      budget: {
        type: 'string',
        enum: ['budget', 'moderate', 'expensive', 'no_limit'],
        default: 'moderate',
        description: 'Commander per-land USD ceilings: budget $5, moderate $15, expensive $50, no_limit uncapped.'
      },
      special_requirements: {
        type: 'array',
        items: { type: 'string', enum: ['utility_lands'] },
        description: 'Request utility_lands to reserve about 5% of land slots for utility lands.'
      },
      color_intensity: {
        type: 'object',
        properties: {
          W: { type: 'number', minimum: 0, maximum: 10 },
          U: { type: 'number', minimum: 0, maximum: 10 },
          B: { type: 'number', minimum: 0, maximum: 10 },
          R: { type: 'number', minimum: 0, maximum: 10 },
          G: { type: 'number', minimum: 0, maximum: 10 }
        },
        description: 'Manual weights (0–10) override automatic allocation. Unspecified colors default to 5.'
      }
    },
    anyOf: [{ required: ['color_requirements'] }, { required: ['commander'] }, { required: ['deck_list'] }]
  };

  constructor(private readonly scryfallClient?: ScryfallClient) {}

  private validateColors(value: unknown): string {
    const normalizedColorRequirements = normalizeTrimmedString(value);
    if (!normalizedColorRequirements || typeof normalizedColorRequirements !== 'string') {
      throw new ValidationError('Color requirements are required');
    }

    const validColors = new Set(['W', 'U', 'B', 'R', 'G']);
    const colors = normalizedColorRequirements.toUpperCase();
    if (colors === 'C') return colors;
    for (const color of colors) {
      if (!validColors.has(color)) {
        throw new ValidationError(`Invalid color: ${color}. Use W, U, B, R, G or C alone`);
      }
    }
    return [...new Set(colors)].join('');
  }

  private validateIntensity(intensity: ManaBaseParams['color_intensity'], colors: string): void {
    if (intensity === undefined) return;
    if (!intensity || typeof intensity !== 'object' || Array.isArray(intensity)) {
      throw new ValidationError('Color intensity must be an object');
    }

    const validIntensityColors = new Set(['W', 'U', 'B', 'R', 'G']);
    for (const [color, value] of Object.entries(intensity)) {
      if (!validIntensityColors.has(color)) {
        throw new ValidationError(`Invalid color intensity key: ${color}`);
      }

      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10) {
        throw new ValidationError(`Color intensity for ${color} must be between 0 and 10`);
      }
    }

    if (colors.split('').every((color) => (intensity[color] ?? 5) === 0)) {
      throw new ValidationError('At least one required color intensity must be greater than 0');
    }
  }

  private validateRequirements(value: unknown): string[] {
    const requirements = normalizeStringArray(value);
    if (requirements === undefined) return [];
    if (!Array.isArray(requirements) || requirements.some(item => normalizeLowercaseString(item) !== 'utility_lands')) {
      throw new ValidationError('Other special requirements are not supported. Use utility_lands or omit special_requirements.');
    }
    return requirements.length ? ['utility_lands'] : [];
  }

  private validateAverage(average: unknown) {
    if (average === undefined) return;
    if (typeof average !== 'number' || !Number.isFinite(average) || average < 0 || average > 10) {
      throw new ValidationError('Average CMC must be between 0 and 10');
    }
  }

  private validateFormat(params: SuggestManaBaseInput) {
    if (params.format === undefined) return params.deck_list === undefined ? undefined : 'commander';
    const format = normalizeLowercaseString(params.format);
    if (typeof format !== 'string' || !MANA_BASE_FORMATS.includes(format)) {
      throw new ValidationError(`Format must be one of: ${MANA_BASE_FORMATS.join(', ')}`);
    }
    return format;
  }

  private validateParams(args: unknown) {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as SuggestManaBaseInput;
    const normalizedColors = params.deck_list !== undefined && params.color_requirements === undefined
      ? undefined : this.validateColors(params.color_requirements);
    const format = this.validateFormat(params);
    const normalizedStrategy = normalizeLowercaseString(params.strategy);
    const normalizedBudget = normalizeLowercaseString(params.budget);
    const deckSize = validateCount(params.deck_size, 'Deck size', {
      ...this.inputSchema.properties.deck_size, default: defaultDeckSize(format),
    });

    this.validateAverage(params.average_cmc);
    if (normalizedColors) this.validateIntensity(params.color_intensity, normalizedColors);

    const strategy = (typeof normalizedStrategy === 'string' ? normalizedStrategy : undefined) || 'midrange';
    const validStrategies = this.inputSchema.properties.strategy.enum;
    if (!validStrategies.includes(strategy)) {
      throw new ValidationError(`Strategy must be one of: ${validStrategies.join(', ')}`);
    }

    const budget = (typeof normalizedBudget === 'string' ? normalizedBudget : undefined) || 'moderate';
    const validBudgets = this.inputSchema.properties.budget.enum;
    if (!validBudgets.includes(budget)) {
      throw new ValidationError(`Budget must be one of: ${validBudgets.join(', ')}`);
    }

    return {
      ...validateLandOptions(params, format),
      color_requirements: normalizedColors,
      deck_size: deckSize,
      deck_list: validateManaList(params.deck_list, format, deckSize),
      format,
      strategy,
      average_cmc: params.average_cmc,
      cheap_draw_ramp_count: params.cheap_draw_ramp_count === undefined ? undefined
        : validateCount(params.cheap_draw_ramp_count, 'Cheap draw/ramp count', {
          ...this.inputSchema.properties.cheap_draw_ramp_count, default: 0,
        }),
      budget,
      color_intensity: params.color_intensity,
      special_requirements: this.validateRequirements(params.special_requirements)
    };
  }

  private async preparePlan(args: unknown) {
    const context = await commanderContext(this.scryfallClient, args, 'mana');
    const input = this.validateParams(context.args);
    const deck = await manaDeck(this.scryfallClient, input.deck_list, context.card, input.color_requirements);
    if (!input.color_requirements && !deck?.identity) {
      throw new ValidationError('Mark the commander in deck_list or supply color_requirements.');
    }
    const colors = input.color_requirements ?? this.validateColors(deck?.identity);
    if (deck?.identity && colors !== 'C' && [...colors].some(color => !deck.identity?.includes(color))) {
      throw new ValidationError('Requested colors must fit the marked commanders in deck_list.');
    }
    if (!input.color_requirements) this.validateIntensity(input.color_intensity, colors);
    const params: ManaBaseParams = { ...input, color_requirements: colors };
    const estimate = deck?.estimate && params.average_cmc === undefined && params.cheap_draw_ramp_count === undefined
      ? deck.estimate : planLands(params);
    return { params, deck, estimate };
  }

  async execute(args: unknown) {
    try {
      const { params, deck, estimate } = await this.preparePlan(args);
      const landCount = estimate.land_count;
      const colorDistribution = deck
        ? allocateSources(params, landCount, deck.weights, deck.report.requirements)
        : calculateColorDistribution(params, landCount);
      const slots = generateLandRecommendations(params, colorDistribution);
      const named = await nameLands(this.scryfallClient, params, colorDistribution, slots, deck?.report);
      const landRecommendations = named?.recommendations ?? slots;
      const advice = manaAdvice(params);
      if (named) advice.tips.unshift(landPricingTip(named.pricing));
      if (params.format === 'commander') advice.tips.unshift(estimate.explanation);
      if (deck) advice.tips.push(...sourceAdvice(params, deck.report, landCount));
      const responseText = formatManaBaseResponse(
        params,
        landCount,
        colorDistribution,
        landRecommendations,
        advice
      );

      return {
        structuredContent: {
          ...(named && { land_pricing: named.pricing }),
          ...(deck && { mana_sources: deck.report }),
          ...(params.format === 'commander' && { land_estimate: estimate }),
          land_count: landCount, color_distribution: colorDistribution, land_recommendations: landRecommendations,
          verification_query: advice.landQuery, recommendations: advice.tips,
          warnings: ['Land counts and cycles are estimates. Verify individual lands with search_cards.'],
        },
        content: [{
          type: 'text',
          text: responseText
        }]
      };
    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      if (error instanceof ValidationError) {
        return {
          content: [{
            type: 'text',
            text: `Validation error: ${error.message}`
          }],
          isError: true
        };
      }

      return {
        content: [{
          type: 'text',
          text: `Unexpected error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`
        }],
        isError: true
      };
    }
  }
}

function landPricingTip({ max_price, known_usd, unfilled_slots }: NonNullable<Awaited<ReturnType<typeof nameLands>>>['pricing']) {
  const cap = max_price === null ? 'no price ceiling' : '$' + max_price.toFixed(2) + ' maximum per land';
  const cost = known_usd === null ? 'No current USD quotes available' : 'Known subtotal $' + known_usd.toFixed(2);
  return `Paper Commander replacement package, ${cap}. ${cost}. Unfilled slots: ${unfilled_slots}. Prices exclude shipping. Check restrictions and availability on Scryfall.`;
}
