import { currentRequestSignal } from '../services/request-context.js';
import { usdCents } from '../services/card-lookup.js';
import { commanderContext, commanderInput, fitsIdentity, normalizeColorIdentity } from '../utils/commander.js';
import { staplesOutput } from '../types/tool-outputs.js';
import { deckCard } from '../utils/deck-results.js';
import { functionalRoles, type CardRole } from '../utils/card-roles.js';
import { cardManaValue, isFrontFaceLand } from '../utils/card-faces.js';
import type { ScryfallCard } from '../types/scryfall-api.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { validateCount, validateOptionalChoice } from '../utils/validators.js';
import { ValidationError } from '../types/mcp-types.js';
import { formatSearchResultsAsText } from '../utils/formatters.js';
import { normalizeLowercaseString, normalizeTrimmedString } from '../utils/input-normalization.js';

interface SearchFormatStaplesInput {
  format: string;
  tier?: string;
  role?: string;
  color_identity?: string;
  max_price?: number;
  limit?: number;
}

/**
 * MCP Tool for finding format-legal candidates with transparent heuristics
 */
export class SearchFormatStaplesTool {
  readonly outputSchema = staplesOutput;
  readonly name = 'search_format_staples';
  readonly description = 'Search format-legal candidates using role and mana efficiency heuristics; not tournament metagame data';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      commander: commanderInput,
      format: {
        type: 'string',
        enum: ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer', 'brawl', 'standardbrawl'],
        description: 'Magic format to analyze'
      },
      tier: {
        type: 'string',
        enum: ['top', 'competitive', 'budget', 'fringe'],
        default: 'competitive',
        description: 'Top favors versatility, competitive favors mana efficiency, budget prioritizes role fit within $5, fringe sorts by name. No tournament data.'
      },
      role: {
        type: 'string',
        enum: ['removal', 'threats', 'utility', 'lands', 'ramp', 'draw', 'counterspells'],
        description: 'Card role in deck archetypes'
      },
      color_identity: {
        type: 'string',
        description: 'Color identity filter (e.g., "wr", "grixis", "colorless")'
      },
      max_price: {
        type: 'number',
        minimum: 0,
        description: 'Maximum price in USD'
      },
      limit: {
        type: 'integer',
        default: 20,
        minimum: 1,
        maximum: 100,
        description: 'Number of results to return'
      }
    },
    anyOf: [{ required: ['format'] }, { required: ['commander'] }]
  };

  constructor(private readonly scryfallClient: ScryfallClient) {}

  private normalizeColorIdentityQuery(colorIdentity: string): string {
    const normalized = colorIdentity.toLowerCase();

    const colorMappings: Record<string, string> = {
      grixis: 'id:ubr',
      esper: 'id:wub',
      bant: 'id:gwu',
      naya: 'id:rgw',
      jund: 'id:brg',
      mardu: 'id:rwb',
      temur: 'id:gur',
      abzan: 'id:wbg',
      jeskai: 'id:urw',
      sultai: 'id:bug',
      colorless: 'id:c'
    };

    if (Object.hasOwn(colorMappings, normalized)) {
      return colorMappings[normalized];
    }

    if (/^[wubrg]+$/.test(normalized) || normalized === 'c') {
      return `id:${normalized}`;
    }

    const guild = normalizeColorIdentity(normalized);
    if (guild?.length === 2) return 'id:' + guild;
    throw new ValidationError('Color identity must be a supported color or color combination');
  }

  /**
   * Validate parameters
   */
  private validateParams(args: unknown): {
    format: string;
    tier: string;
    role?: string;
    color_identity?: string;
    max_price?: number;
    limit: number;
  } {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as SearchFormatStaplesInput;
    const normalizedFormat = normalizeLowercaseString(params.format);
    const normalizedTier = normalizeLowercaseString(params.tier);
    const normalizedRole = normalizeLowercaseString(params.role);
    const normalizedColorIdentity = normalizeTrimmedString(params.color_identity);

    if (!normalizedFormat || typeof normalizedFormat !== 'string') {
      throw new ValidationError('Format is required and must be a string');
    }

    const validFormats = this.inputSchema.properties.format.enum;
    if (!validFormats.includes(normalizedFormat)) {
      throw new ValidationError(`Format must be one of: ${validFormats.join(', ')}`);
    }

    const tier = (typeof normalizedTier === 'string' ? normalizedTier : undefined) || 'competitive';
    const validTiers = this.inputSchema.properties.tier.enum;
    if (!validTiers.includes(tier)) {
      throw new ValidationError(`Tier must be one of: ${validTiers.join(', ')}`);
    }

    const role = validateOptionalChoice(normalizedRole, 'Role', this.inputSchema.properties.role.enum);

    if (params.max_price !== undefined) {
      if (!Number.isFinite(params.max_price) || params.max_price < 0) {
        throw new ValidationError('Max price must be a non-negative number');
      }
    }

    if (params.color_identity !== undefined) {
      if (typeof normalizedColorIdentity !== 'string' || !normalizedColorIdentity) {
        throw new ValidationError('Color identity must be a supported color or color combination');
      }
      this.normalizeColorIdentityQuery(normalizedColorIdentity);
    }

    const limit = validateCount(params.limit, 'Limit', this.inputSchema.properties.limit);

    return {
      format: normalizedFormat,
      tier,
      role,
      color_identity: typeof normalizedColorIdentity === 'string' ? normalizedColorIdentity : undefined,
      max_price: params.max_price,
      limit
    };
  }

  async execute(args: unknown) {
    try {
      // Validate parameters
      const context = await commanderContext(this.scryfallClient, args, 'search');
      const params = this.validateParams(context.args);

      // Build search query
      const query = this.buildSearchQuery(params);

      const ranked = params.tier !== 'fringe';
      const results = await this.scryfallClient.searchCards({
        query,
        limit: ranked ? 175 : params.limit,
        ...searchOrder(params.format, params.tier),
      });

      const eligible = eligibleStaples(results.data, params);
      const data = ranked ? rankStaples(eligible, params.tier, params.role, params.format) : eligible;
      const evidence = describeTier(params.format, params.tier, results.data.length);
      const responseText = [
        `**Heuristic candidate search:** ${evidence}; this is not tournament metagame data.`,
        '',
        formatSearchResultsAsText({ ...results, data, total_cards: eligible.length === results.data.length ? results.total_cards : eligible.length }, 1, params.limit, { allowPageNavigation: false }),
      ].join('\n');

      const cards = data.slice(0, params.limit).map(deckCard);
      return {
        structuredContent: {
          cards, query, evidence, format: params.format, tier: params.tier, sampled: results.data.length,
          recommendations: cards.map(card => card.name), warnings: ['Heuristic candidates only. No tournament data.', ...results.warnings ?? []],
        },
        content: [
          {
            type: 'text',
            text: responseText
          }
        ]
      };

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

  /**
   * Build Scryfall search query based on parameters
   */
  private buildSearchQuery(params: {
    format: string;
    tier: string;
    role?: string;
    color_identity?: string;
    max_price?: number;
  }): string {
    let query = `f:${params.format}`;

    // Add role-specific search terms
    if (params.role) {
      query += ` ${this.getRoleSearchTerms(params.role)}`;
    }

    // Add color identity filter
    if (params.color_identity) {
      const colorFilter = this.normalizeColorIdentityQuery(params.color_identity);
      if (colorFilter) {
        query += ` ${colorFilter}`;
      }
    }

    // Add price filter
    if (params.max_price !== undefined) {
      query += ` usd<=${params.max_price}`;
    }

    if (params.tier === 'budget') query += ' usd<=5';

    return query;
  }

  /**
   * Get search terms for specific card roles
   */
  private getRoleSearchTerms(role: string): string {
    switch (role) {
      case 'removal':
        return '(otag:removal OR o:"destroy target" OR o:"exile target" OR o:"destroy all creatures" OR o:"exile all creatures")';
      case 'threats':
        return '(t:creature OR t:planeswalker) (pow>=3 OR loy>=3)';
      case 'utility':
        return '(t:artifact OR t:enchantment OR (t:instant AND (o:draw OR o:search)))';
      case 'lands':
        return 't:land';
      case 'ramp':
        return '-t:land (o:"add " OR (o:"search your library" o:"onto the battlefield"))';
      case 'draw':
        return 'o:"draw "';
      case 'counterspells':
        return 'function:counterspell';
      default:
        return '';
    }
  }
}

function searchOrder(format: string, tier: string) {
  if (tier === 'fringe') return { order: 'name' };
  if (format === 'commander') return { order: 'edhrec' };
  return { order: 'released', direction: 'desc' };
}

function describeTier(format: string, tier: string, size: number): string {
  if (tier === 'fringe') return 'ordered by name';
  const source = format === 'commander' ? 'EDHREC rank' : 'newest printings first';
  if (tier === 'budget') return 'up to $5, sampled by ' + source + ', prioritizing role fit and mana efficiency';
  const preference = tier === 'top' ? 'versatility then mana efficiency' : 'mana efficiency then versatility';
  return `sampled ${size} by ${source}, ranked by role fit, then ${preference}`;
}

const roleGroups: Record<string, CardRole[]> = {
  removal: ['targeted removal', 'board wipe'],
  draw: ['card draw'],
  ramp: ['mana production', 'land ramp'],
  counterspells: ['counterspell'],
};

function rankStaples(cards: ScryfallCard[], tier: string, role: string | undefined, format: string): ScryfallCard[] {
  const requested = role ? roleGroups[role] : undefined;
  const ranked = cards.map(card => {
    const effects = functionalRoles(card);
    const fit = requested ? effects.some(effect => requested.includes(effect)) : effects.length > 0;
    const land = isFrontFaceLand(card);
    // Zero mana on a land isn't a casting-cost advantage over spells.
    const efficiency = land ? 0 : Math.max(0, 6 - cardManaValue(card));
    return { card, fit: Number(fit), efficiency, versatility: effects.length };
  });
  ranked.sort((a, b) => {
    const efficiency = b.efficiency - a.efficiency;
    const versatility = b.versatility - a.versatility;
    if (a.fit !== b.fit) return b.fit - a.fit;
    const quality = tier === 'top' ? versatility || efficiency : efficiency || versatility;
    if (quality || tier !== 'budget') return quality;
    return budgetTieBreak(a.card, b.card, format);
  });
  return ranked.map(item => item.card);
}

function budgetTieBreak(a: ScryfallCard, b: ScryfallCard, format: string) {
  if (format === 'commander') {
    const popularity = (a.edhrec_rank ?? Number.MAX_SAFE_INTEGER) - (b.edhrec_rank ?? Number.MAX_SAFE_INTEGER);
    if (popularity) return popularity;
  }
  return Number(a.prices.usd) - Number(b.prices.usd);
}

function eligibleStaples(cards: ScryfallCard[], params: SearchFormatStaplesInput) {
  const identity = normalizeColorIdentity(params.color_identity);
  const ceiling = params.tier === 'budget' ? Math.min(5, params.max_price ?? 5) : params.max_price;
  return cards.filter(card => {
    if (!fitsIdentity(card, identity)) return false;
    if (ceiling === undefined) return true;
    const price = (usdCents(card) ?? Number.NaN) / 100;
    return Number.isFinite(price) && price <= ceiling;
  });
}
