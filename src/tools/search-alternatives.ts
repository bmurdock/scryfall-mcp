import { currentRequestSignal } from '../services/request-context.js';
import { commanderContext, commanderInput, fitsIdentity, identityOf, normalizeColorIdentity } from '../utils/commander.js';
import { alternativesOutput } from '../types/tool-outputs.js';
import { deckCard } from '../utils/deck-results.js';
import type { ToolResponse } from '../types/mcp-registry.js';
import { functionalRoles, rankAlternatives, roles, type CardRole } from '../utils/card-roles.js';
import { cardManaValue, cardTypeLine, extractPrimaryCardType } from '../utils/card-faces.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { validateCount } from '../utils/validators.js';
import { ValidationError, ScryfallAPIError } from '../types/mcp-types.js';
import { formatPriceEvidence, formatSearchResultsAsText } from '../utils/formatters.js';
import { resolveCardName, usdCents } from '../services/card-lookup.js';
import { ScryfallCard, ScryfallSearchResponse } from '../types/scryfall-api.js';
import { normalizeLowercaseString, normalizeTrimmedString } from '../utils/input-normalization.js';
import { excludeLogicalCardFromQuery, isSameLogicalCard } from '../utils/card-identity.js';

interface SearchAlternativesInput {
  color_identity?: string;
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
  readonly outputSchema = alternativesOutput;
  readonly name = 'search_alternatives';
  readonly description = 'Find role, price, type, and mana-value heuristic candidates; not verified functional upgrades';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      commander: commanderInput,
      color_identity: { type: 'string', description: 'Allowed deck colors, e.g. BR, Rakdos or colorless. Commander defaults to target identity without a commander.' },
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
        enum: ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer', 'brawl', 'standardbrawl'],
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
        description: 'Match a recognized primary Oracle role, type and nearby mana value. Unknown roles use a labeled type and mana-value fallback.'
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

  /**
   * Validate parameters
   */
  private validateParams(args: unknown): {
    color_identity?: string;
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
    const identity = normalizeColorIdentity(params.color_identity);
    if (params.color_identity !== undefined && !identity) throw new ValidationError('Invalid color identity.');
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

    if (normalizedFormat !== undefined) {
      const validFormats = this.inputSchema.properties.format.enum;
      if (typeof normalizedFormat !== 'string' || !validFormats.includes(normalizedFormat)) {
        throw new ValidationError(`Format must be one of: ${validFormats.join(', ')}`);
      }
    }

    validatePriceBound(params.max_price, 'Max');
    validatePriceBound(params.min_price, 'Min');

    const preserveFunction = params.preserve_function === undefined ? true : params.preserve_function;
    if (typeof preserveFunction !== 'boolean') {
      throw new ValidationError('Preserve function must be a boolean');
    }

    const limit = validateCount(params.limit, 'Limit', this.inputSchema.properties.limit);

    return {
      target_card: normalizedTargetCard,
      color_identity: identity,
      direction: normalizedDirection,
      format: typeof normalizedFormat === 'string' ? normalizedFormat : undefined,
      max_price: params.max_price,
      min_price: params.min_price,
      preserve_function: preserveFunction,
      limit
    };
  }

  async execute(args: unknown): Promise<ToolResponse> {
    try {
      // Validate parameters
      const context = await commanderContext(this.scryfallClient, args, 'search');
      const params = this.validateParams(context.args);

      const resolution = await this.resolveTarget(params.target_card);
      if (!resolution) {
        const text = `Target card not found: "${params.target_card}". Please check the card name.`;
        return { content: [{ type: 'text', text }], isError: true };
      }
      if (['commander', 'brawl', 'standardbrawl'].includes(params.format ?? '')) params.color_identity ??= identityOf(resolution.card);
      return await this.searchCandidates(params, resolution);
    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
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

  private async resolveTarget(identifier: string) {
    try {
      return await resolveCardName(this.scryfallClient, identifier, 'card_prices');
    } catch (error) {
      if (error instanceof ScryfallAPIError && error.status === 404) return null;
      throw error;
    }
  }

  private async searchCandidates(
    params: ReturnType<SearchAlternativesTool['validateParams']>,
    resolution: Awaited<ReturnType<typeof resolveCardName>>
  ) {
    const { card: targetCard } = resolution;
    const targetPrice = (usdCents(targetCard) ?? Number.NaN) / 100;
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
    const targetRoles = params.preserve_function ? functionalRoles(targetCard) : [];
    const primary = targetRoles[0];
    const query = excludeLogicalCardFromQuery(primary ? filters + ' ' + roles[primary].query : filters, targetCard);

    // Execute search
    const results = await this.scryfallClient.searchCards({
      query,
      limit: primary ? Math.min(175, Math.max(30, params.limit * 3)) : params.limit,
      order: this.getOrderForDirection(params.direction, params.format),
      unique: 'cards'
    });

    // Check the displayed printing against the same bounds as the query.
    const eligible = results.data.filter(card =>
      fitsIdentity(card, params.color_identity) && !isSameLogicalCard(card, targetCard) &&
      matchesPrice(card, params.direction, targetPrice, minPrice, maxPrice));
    const alternatives = primary ? rankAlternatives(eligible, targetRoles, targetCard) : eligible;
    const filteredResults = {
      ...results,
      total_cards: !primary && alternatives.length === results.data.length ? results.total_cards : alternatives.length,
      has_more: !primary && results.has_more,
      data: alternatives
    };

    return this.formatAlternatives(params, resolution, targetPrice, primary, results.data.length, filteredResults, query);
  }

  private formatAlternatives(
    params: ReturnType<SearchAlternativesTool['validateParams']>,
    { card: targetCard, fuzzy }: Awaited<ReturnType<typeof resolveCardName>>,
    targetPrice: number, primary: CardRole | undefined, sampled: number, filteredResults: ScryfallSearchResponse, query: string
  ) {
    let responseText = `**Alternatives for ${targetCard.name}** (${params.direction}):\n`;
    if (fuzzy) responseText += 'Fuzzy match: ' + params.target_card + ' -> ' + targetCard.name + '\n';
    if (Number.isFinite(targetPrice)) {
      responseText += 'Target price: USD ' + targetPrice.toFixed(2) + ' ' + formatPriceEvidence(targetCard) + '\n';
    }
    const evidence = describeRoleMatch(params.preserve_function, primary, sampled);
    responseText += evidence;
    responseText += '*Candidates are not verified functional replacements or upgrades. Compare targets, costs and restrictions.*\n\n';

    if (filteredResults.data.length === 0) {
      responseText += `No ${params.direction} alternatives found for "${targetCard.name}"`;
      if (params.format) {
        responseText += ` in ${params.format}`;
      }
      responseText += '. Try adjusting your search criteria.';
    } else {
      responseText += formatSearchResultsAsText(filteredResults, 1, params.limit, { allowPageNavigation: false });
    }

    const cards = filteredResults.data.slice(0, params.limit).map(deckCard);
    const warnings = ['Candidates are not verified functional replacements or upgrades.', ...filteredResults.warnings ?? []];
    if (fuzzy) warnings.push('Fuzzy match: ' + params.target_card + ' -> ' + targetCard.name);
    return {
      structuredContent: {
        cards, query, sampled, direction: params.direction, target: deckCard(targetCard), fuzzy,
        evidence: evidence.trim(), recommendations: cards.map(card => card.name), warnings,
      },
      content: [
        {
          type: 'text',
          text: responseText
        }
      ]
    };
  }

  /**
   * Build search query for finding alternatives
   */
  private buildAlternativesQuery(targetCard: ScryfallCard, params: {
    color_identity?: string;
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

    if (params.color_identity) {
      query += params.color_identity === 'c' ? 'ci:c ' : 'ci<=' + params.color_identity + ' ';
    }

    // Add coarse type and mana-value constraints if requested.
    if (params.preserve_function) {
      // Match primary type
      const primaryType = extractPrimaryCardType(cardTypeLine(targetCard));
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
  private getOrderForDirection(direction: string, format?: string): string {
    switch (direction) {
      case 'cheaper':
        return 'usd';
      case 'upgrade':
        return format === 'commander' ? 'edhrec' : 'cmc';
      case 'similar':
        return 'name';
      default:
        return 'name';
    }
  }
}

function validatePriceBound(price: unknown, label: 'Max' | 'Min'): void {
  if (price !== undefined && (typeof price !== 'number' || !Number.isFinite(price) || price < 0)) {
    throw new ValidationError(label + ' price must be a non-negative number');
  }
}

function matchesPrice(
  card: ScryfallCard, direction: string, targetPrice: number, minPrice?: number, maxPrice?: number
): boolean {
  const usd = (usdCents(card) ?? Number.NaN) / 100;
  if (!Number.isFinite(usd)) return direction === 'similar' && minPrice === undefined && maxPrice === undefined;
  if (direction === 'cheaper' && usd >= targetPrice) return false;
  if (direction === 'upgrade' && usd <= targetPrice) return false;
  return (maxPrice === undefined || usd <= maxPrice) && (minPrice === undefined || usd >= minPrice);
}

function describeRoleMatch(preserve: boolean, primary: CardRole | undefined, examined: number): string {
  if (!preserve) return 'Functional matching disabled.\n';
  if (!primary) return 'No recognized role. Using type and mana value as a fallback.\n';
  return `Required Oracle role: ${primary}. Ranked by shared roles and mana value among ${examined} sampled cards.\n`;
}
