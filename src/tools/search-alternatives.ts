import { cardManaValue, cardTypeLine } from '../utils/card-faces.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { validateCount } from '../utils/validators.js';
import { ValidationError, ScryfallAPIError } from '../types/mcp-types.js';
import { formatPriceEvidence, formatSearchResultsAsText } from '../utils/formatters.js';
import { resolveCardName } from '../services/card-lookup.js';
import { ScryfallCard } from '../types/scryfall-api.js';
import { normalizeLowercaseString, normalizeTrimmedString } from '../utils/input-normalization.js';
import { excludeLogicalCardFromQuery, isSameLogicalCard } from '../utils/card-identity.js';

interface SearchAlternativesInput {
  target_card: string;
  direction: string;
  format?: string;
  max_price?: number;
  min_price?: number;
  preserve_function?: boolean;
  limit?: number;
}

/**
 * MCP Tool for finding candidates with transparent price, type, and mana-value heuristics
 */
export class SearchAlternativesTool {
  readonly name = 'search_alternatives';
  readonly description = 'Find price, type, and mana-value heuristic candidates; not verified functional upgrades';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      target_card: {
        type: 'string',
        description: 'Card to find alternatives for'
      },
      direction: {
        type: 'string',
        enum: ['cheaper', 'upgrade', 'similar'],
        description: 'Price and ordering heuristic to apply; labels do not establish functional quality'
      },
      format: {
        type: 'string',
        enum: ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer'],
        description: 'Format legality requirement'
      },
      max_price: {
        type: 'number',
        minimum: 0,
        description: 'Maximum price constraint'
      },
      min_price: {
        type: 'number',
        minimum: 0,
        description: 'Minimum price constraint'
      },
      preserve_function: {
        type: 'boolean',
        default: true,
        description: 'Constrain primary card type and nearby mana value; does not establish functional equivalence'
      },
      limit: {
        type: 'integer',
        default: 10,
        minimum: 1,
        maximum: 50,
        description: 'Number of alternatives to return'
      }
    },
    required: ['target_card', 'direction']
  };

  constructor(private readonly scryfallClient: ScryfallClient) {}

  private extractPrimaryCardType(typeLine: string): string | null {
    const normalized = typeLine.toLowerCase().split('—')[0];
    const typePriority = ['creature', 'instant', 'sorcery', 'artifact', 'enchantment', 'planeswalker', 'land', 'battle'];
    return typePriority.find(type => normalized.includes(type)) ?? null;
  }

  /**
   * Validate parameters
   */
  private validateParams(args: unknown): {
    target_card: string;
    direction: string;
    format?: string;
    max_price?: number;
    min_price?: number;
    preserve_function: boolean;
    limit: number;
  } {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as SearchAlternativesInput;
    const normalizedTargetCard = normalizeTrimmedString(params.target_card);
    const normalizedDirection = normalizeLowercaseString(params.direction);
    const normalizedFormat = normalizeLowercaseString(params.format);

    if (!normalizedTargetCard || typeof normalizedTargetCard !== 'string') {
      throw new ValidationError('Target card is required and must be a string');
    }

    if (!normalizedDirection || typeof normalizedDirection !== 'string') {
      throw new ValidationError('Direction is required and must be a string');
    }

    const validDirections = ['cheaper', 'upgrade', 'similar'];
    if (!validDirections.includes(normalizedDirection)) {
      throw new ValidationError(`Direction must be one of: ${validDirections.join(', ')}`);
    }

    if (normalizedFormat) {
      const validFormats = ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer'];
      if (typeof normalizedFormat !== 'string' || !validFormats.includes(normalizedFormat)) {
        throw new ValidationError(`Format must be one of: ${validFormats.join(', ')}`);
      }
    }

    if (params.max_price !== undefined) {
      if (typeof params.max_price !== 'number' || params.max_price < 0) {
        throw new ValidationError('Max price must be a non-negative number');
      }
    }

    if (params.min_price !== undefined) {
      if (typeof params.min_price !== 'number' || params.min_price < 0) {
        throw new ValidationError('Min price must be a non-negative number');
      }
    }

    const preserveFunction = params.preserve_function ?? true;
    if (typeof preserveFunction !== 'boolean') {
      throw new ValidationError('Preserve function must be a boolean');
    }

    const limit = validateCount(params.limit, 'Limit', this.inputSchema.properties.limit);

    return {
      target_card: normalizedTargetCard,
      direction: normalizedDirection,
      format: typeof normalizedFormat === 'string' ? normalizedFormat : undefined,
      max_price: params.max_price,
      min_price: params.min_price,
      preserve_function: preserveFunction,
      limit
    };
  }

  async execute(args: unknown) {
    try {
      // Validate parameters
      const params = this.validateParams(args);

      // First, get the target card to analyze its properties
      let resolution;
      try {
        resolution = await resolveCardName(this.scryfallClient, params.target_card, 'card_prices');
      } catch (error) {
        if (error instanceof ScryfallAPIError && error.status === 404) {
          return {
            content: [
              {
                type: 'text',
                text: `Target card not found: "${params.target_card}". Please check the card name.`
              }
            ],
            isError: true
          };
        }
        throw error;
      }

      const { card: targetCard, fuzzy } = resolution;
      const targetPrice = Number.parseFloat(targetCard.prices?.usd ?? '');
      if (
        (params.direction === 'cheaper' || params.direction === 'upgrade') &&
        !Number.isFinite(targetPrice)
      ) {
        return {
          content: [{
            type: 'text',
            text: `Target card needs a USD price before ${params.direction} alternatives can be compared.`
          }],
          isError: true
        };
      }

      // Build search query for alternatives
      const { filters, minPrice, maxPrice } = this.buildAlternativesQuery(targetCard, params, targetPrice);
      const query = excludeLogicalCardFromQuery(filters, targetCard);

      // Execute search
      const results = await this.scryfallClient.searchCards({
        query,
        limit: params.limit,
        order: this.getOrderForDirection(params.direction),
        unique: 'cards'
      });

      // Check the displayed printing against the same bounds as the query.
      const alternatives = results.data.filter(card => {
        if (isSameLogicalCard(card, targetCard)) return false;
        const usd = Number.parseFloat(card.prices?.usd ?? '');
        if (params.direction === 'cheaper' && !(usd < targetPrice)) return false;
        if (params.direction === 'upgrade' && !(usd > targetPrice)) return false;
        return (maxPrice === undefined || usd <= maxPrice) && (minPrice === undefined || usd >= minPrice);
      });
      const filteredResults = {
        ...results,
        total_cards: alternatives.length === results.data.length ? results.total_cards : alternatives.length,
        data: alternatives
      };

      // Format results
      let responseText = `**Alternatives for ${targetCard.name}** (${params.direction}):\n`;
      if (fuzzy) responseText += 'Fuzzy match: ' + params.target_card + ' -> ' + targetCard.name + '\n';
      if (Number.isFinite(targetPrice)) {
        responseText += 'Target price: USD ' + targetPrice.toFixed(2) + ' ' + formatPriceEvidence(targetCard) + '\n';
      }
      responseText += '*Candidates use primary type, nearby mana value, price, and sort-order heuristics. They are not verified functional replacements or upgrades.*\n\n';
      
      if (filteredResults.data.length === 0) {
        responseText += `No ${params.direction} alternatives found for "${targetCard.name}"`;
        if (params.format) {
          responseText += ` in ${params.format}`;
        }
        responseText += '. Try adjusting your search criteria.';
      } else {
        responseText += formatSearchResultsAsText(filteredResults, 1, params.limit, { allowPageNavigation: false });
      }

      return {
        content: [
          {
            type: 'text',
            text: responseText
          }
        ]
      };

    } catch (error) {
      // Handle validation errors
      if (error instanceof ValidationError) {
        return {
          content: [
            {
              type: 'text',
              text: `Validation error: ${error.message}`
            }
          ],
          isError: true
        };
      }

      // Generic error handling
      return {
        content: [
          {
            type: 'text',
            text: `Unexpected error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`
          }
        ],
        isError: true
      };
    }
  }

  /**
   * Build search query for finding alternatives
   */
  private buildAlternativesQuery(targetCard: ScryfallCard, params: {
    direction: string;
    format?: string;
    max_price?: number;
    min_price?: number;
    preserve_function: boolean;
  }, targetPrice: number) {
    let query = '';

    // Add format constraint
    if (params.format) {
      query += `f:${params.format} `;
    }

    // Add coarse type and mana-value constraints if requested.
    if (params.preserve_function) {
      // Match primary type
      const primaryType = this.extractPrimaryCardType(cardTypeLine(targetCard));
      if (primaryType) {
        query += `t:${primaryType} `;
      }

      // Match mana value (within 1)
      const cmc = cardManaValue(targetCard);
      if (cmc > 0) {
        query += `(cmc:${cmc} OR cmc:${Math.max(0, cmc - 1)} OR cmc:${cmc + 1}) `;
      }
    }

    // Compare in cents so rounding cannot exclude a card exactly at the threshold.
    const targetCents = Math.round(targetPrice * 100);
    let maxPrice = params.max_price;
    let minPrice = params.min_price;

    if (params.direction === 'cheaper') {
      // An explicit cap may narrow the search, but must not make a higher-priced
      // card qualify as a cheaper alternative.
      query += `usd<${targetPrice} `;
      maxPrice = Math.min(maxPrice ?? Infinity, Math.floor(targetCents * 80 / 100) / 100);
    } else if (params.direction === 'upgrade') {
      // Keep the direction meaningful even when callers supply an additional floor.
      query += `usd>${targetPrice} `;
      minPrice = Math.max(minPrice ?? 0, Math.ceil(targetCents * 120 / 100) / 100);
    }

    if (maxPrice !== undefined) {
      query += `usd<=${maxPrice} `;
    }
    if (minPrice !== undefined) {
      query += `usd>=${minPrice} `;
    }

    return { filters: query.trim(), minPrice, maxPrice };
  }

  /**
   * Get sort order based on direction
   */
  private getOrderForDirection(direction: string): string {
    switch (direction) {
      case 'cheaper':
        return 'usd';
      case 'upgrade':
        return 'edhrec';
      case 'similar':
        return 'name';
      default:
        return 'name';
    }
  }
}
