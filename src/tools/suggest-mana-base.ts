import { defaultDeckSize } from '../utils/deck-size.js';
import { validateCount } from '../utils/validators.js';
import { ValidationError } from '../types/mcp-types.js';
import { formatManaBaseResponse } from './suggest-mana-base/formatter.js';
import {
  calculateColorDistribution,
  calculateLandCount,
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
  readonly name = 'suggest_mana_base';
  readonly description = 'Estimate land counts and fixing categories, with a Scryfall query to check individual candidates';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      color_requirements: {
        type: 'string',
        description: 'Color requirements (e.g., "WU", "RBG", "WUBRG")'
      },
      deck_size: {
        type: 'integer',
        minimum: 40,
        maximum: 250,
        description: 'Total deck size. Defaults to 100 for Commander and Brawl and 60 for other formats.'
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
        description: 'Average converted mana cost of non-land cards'
      },
      budget: {
        type: 'string',
        enum: ['budget', 'moderate', 'expensive', 'no_limit'],
        default: 'moderate',
        description: 'Budget constraint for land recommendations'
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
        description: 'Color intensity requirements (1-10 scale)'
      }
    },
    required: ['color_requirements']
  };

  constructor(_unused?: unknown) {
    void _unused;
  }

  private validateParams(args: unknown): ManaBaseParams {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as SuggestManaBaseInput;
    const normalizedColorRequirements = normalizeTrimmedString(params.color_requirements);
    const normalizedFormat = normalizeLowercaseString(params.format);
    const normalizedStrategy = normalizeLowercaseString(params.strategy);
    const normalizedBudget = normalizeLowercaseString(params.budget);
    const normalizedSpecialRequirements = normalizeStringArray(params.special_requirements);

    if (!normalizedColorRequirements || typeof normalizedColorRequirements !== 'string') {
      throw new ValidationError('Color requirements are required');
    }

    const validColors = new Set(['W', 'U', 'B', 'R', 'G']);
    const colors = normalizedColorRequirements.toUpperCase();
    for (const color of colors) {
      if (!validColors.has(color)) {
        throw new ValidationError(`Invalid color: ${color}. Use W, U, B, R, G`);
      }
    }
    const normalizedColors = [...new Set(colors)].join('');

    if (params.format !== undefined &&
        (typeof normalizedFormat !== 'string' || !MANA_BASE_FORMATS.includes(normalizedFormat))) {
      throw new ValidationError(`Format must be one of: ${MANA_BASE_FORMATS.join(', ')}`);
    }

    const format = typeof normalizedFormat === 'string' ? normalizedFormat : undefined;
    const deckSize = validateCount(params.deck_size, 'Deck size', {
      ...this.inputSchema.properties.deck_size, default: defaultDeckSize(format),
    });

    if (params.average_cmc !== undefined) {
      if (typeof params.average_cmc !== 'number' || params.average_cmc < 0 || params.average_cmc > 10) {
        throw new ValidationError('Average CMC must be between 0 and 10');
      }
    }

    if (params.color_intensity !== undefined) {
      if (!params.color_intensity || typeof params.color_intensity !== 'object' || Array.isArray(params.color_intensity)) {
        throw new ValidationError('Color intensity must be an object');
      }

      const validIntensityColors = new Set(['W', 'U', 'B', 'R', 'G']);
      for (const [color, value] of Object.entries(params.color_intensity)) {
        if (!validIntensityColors.has(color)) {
          throw new ValidationError(`Invalid color intensity key: ${color}`);
        }

        if (typeof value !== 'number' || value < 0 || value > 10) {
          throw new ValidationError(`Color intensity for ${color} must be between 0 and 10`);
        }
      }

      if (normalizedColors.split('').every((color) => (params.color_intensity?.[color] ?? 5) === 0)) {
        throw new ValidationError('At least one required color intensity must be greater than 0');
      }
    }

    const strategy = (typeof normalizedStrategy === 'string' ? normalizedStrategy : undefined) || 'midrange';
    const validStrategies = ['aggro', 'midrange', 'control', 'combo', 'ramp'];
    if (!validStrategies.includes(strategy)) {
      throw new ValidationError(`Strategy must be one of: ${validStrategies.join(', ')}`);
    }

    const budget = (typeof normalizedBudget === 'string' ? normalizedBudget : undefined) || 'moderate';
    const validBudgets = ['budget', 'moderate', 'expensive', 'no_limit'];
    if (!validBudgets.includes(budget)) {
      throw new ValidationError(`Budget must be one of: ${validBudgets.join(', ')}`);
    }

    if (normalizedSpecialRequirements !== undefined &&
        (!Array.isArray(normalizedSpecialRequirements) || normalizedSpecialRequirements.length > 0)) {
      throw new ValidationError('Special mana base requirements are not supported. Omit special_requirements for an unconstrained estimate.');
    }

    return {
      color_requirements: normalizedColors,
      deck_size: deckSize,
      format,
      strategy,
      average_cmc: params.average_cmc,
      budget,
      color_intensity: params.color_intensity,
      special_requirements: []
    };
  }

  async execute(args: unknown) {
    try {
      const params = this.validateParams(args);
      const landCount = calculateLandCount(params);
      const colorDistribution = calculateColorDistribution(params, landCount);
      const landRecommendations = await generateLandRecommendations(params, colorDistribution);
      const responseText = formatManaBaseResponse(
        params,
        landCount,
        colorDistribution,
        landRecommendations
      );

      return {
        content: [{
          type: 'text',
          text: responseText
        }]
      };
    } catch (error) {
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
