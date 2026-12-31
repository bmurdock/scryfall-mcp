import { copyPriceObservation } from '../services/card-lookup.js';
import { commanderContext, commanderInput, fitsIdentity } from '../utils/commander.js';
import { cardOracleText } from '../utils/card-faces.js';
import { synergyOutput } from '../types/tool-outputs.js';
import { synergyProfile, supportFor } from '../utils/card-synergy.js';
import { deckCard } from '../utils/deck-results.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { currentRequestSignal } from '../services/request-context.js';
import { validateCount, validateOptionalChoice } from '../utils/validators.js';
import { RateLimitError, ValidationError, ScryfallAPIError } from '../types/mcp-types.js';
import { MagicFormat, ScryfallCard } from '../types/scryfall-api.js';
import { isSameLogicalCard } from '../utils/card-identity.js';
import { normalizeLowercaseString, normalizeTrimmedString } from '../utils/input-normalization.js';
import {
  buildBaseQuery,
  buildSynergyCandidates,
  getFallbackQueries,
  normalizeColorIdentity,
  resolveColorIdentityConstraint
} from './find-synergistic-cards/query-builder.js';
import {
  formatResultsWithSynergyExplanations, generateSynergyExplanation, groupByLayer,
  diversifyResults
} from './find-synergistic-cards/result-formatter.js';
import {
  FindSynergisticCardsInput,
  SynergyCard,
  SynergyQuery
} from './find-synergistic-cards/types.js';

const MAX_PRIMARY_QUERY_CANDIDATES = 15;
const MAX_FALLBACK_QUERY_CANDIDATES = 6;

interface ValidatedSynergyParams {
  focus_card: string;
  synergy_type?: string;
  format?: MagicFormat;
  exclude_colors?: string;
  max_cmc?: number;
  include_lands: boolean;
  limit: number;
  arena_only: boolean;
  color_identity?: string;
}

/**
 * MCP Tool for finding cards that synergize with a specific card, theme, or archetype
 */
export class FindSynergisticCardsTool {
  readonly outputSchema = synergyOutput;
  readonly name = 'find_synergistic_cards';
  readonly description = 'Find cards that synergize with a specific card, theme, or archetype';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      commander: commanderInput,
      focus_card: {
        type: 'string',
        description: 'Card name or theme to build around'
      },
      synergy_type: {
        type: 'string',
        enum: ['tribal', 'combo', 'archetype', 'keyword', 'theme', 'mechanic'],
        description: 'Combo searches require a focus card and look for complementary Oracle text. Candidates are unverified.'
      },
      format: {
        type: 'string',
        enum: ['standard', 'modern', 'legacy', 'vintage', 'commander', 'pioneer', 'brawl', 'standardbrawl'],
        description: 'Format legality requirement'
      },
      exclude_colors: {
        type: 'string',
        description: 'Colors to exclude from results (e.g., "rb" to exclude red and black)'
      },
      max_cmc: {
        type: 'number',
        minimum: 0,
        description: 'Maximum mana value'
      },
      include_lands: {
        type: 'boolean',
        default: true,
        description: 'Include synergistic lands'
      },
      limit: {
        type: 'integer',
        default: 15,
        minimum: 1,
        maximum: 50,
        description: 'Number of synergistic cards to return'
      },
      arena_only: {
        type: 'boolean',
        default: false,
        description: 'Only return cards available in Arena'
      },
      color_identity: {
        type: 'string',
        description: 'Restrict results to this color identity (for example "UR", "Izzet", or "blue red")'
      }
    },
    anyOf: [{ required: ['focus_card'] }, { required: ['commander'] }]
  };

  constructor(private readonly scryfallClient: ScryfallClient) {}

  /**
   * Validate parameters
   */
  private validateParams(args: unknown): ValidatedSynergyParams {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as FindSynergisticCardsInput;
    const normalizedFocusCard = normalizeTrimmedString(params.focus_card);
    const normalizedSynergyType = normalizeLowercaseString(params.synergy_type);
    const normalizedFormat = normalizeLowercaseString(params.format);
    const normalizedExcludeColors = normalizeLowercaseString(params.exclude_colors);
    const normalizedColorIdentity = normalizeColorIdentity(params.color_identity);

    if (!normalizedFocusCard || typeof normalizedFocusCard !== 'string') {
      throw new ValidationError('Focus card is required and must be a string');
    }

    const { properties } = this.inputSchema;
    const synergyType = validateOptionalChoice(normalizedSynergyType, 'Synergy type', properties.synergy_type.enum);
    const format = validateOptionalChoice(normalizedFormat, 'Format', properties.format.enum);

    if (normalizedExcludeColors && typeof normalizedExcludeColors !== 'string') {
      throw new ValidationError('Exclude colors must be a string');
    }

    if (params.color_identity !== undefined && !normalizedColorIdentity) {
      throw new ValidationError('Color identity must include one or more Magic colors');
    }

    if (params.max_cmc !== undefined) {
      if (typeof params.max_cmc !== 'number' || params.max_cmc < 0) {
        throw new ValidationError('Max CMC must be a non-negative number');
      }
    }

    const includeLands = params.include_lands ?? true;
    if (typeof includeLands !== 'boolean') {
      throw new ValidationError('Include lands must be a boolean');
    }

    const limit = validateCount(params.limit, 'Limit', this.inputSchema.properties.limit);

    const arenaOnly = params.arena_only ?? false;
    if (typeof arenaOnly !== 'boolean') {
      throw new ValidationError('Arena only must be a boolean');
    }

    return {
      focus_card: normalizedFocusCard,
      synergy_type: synergyType,
      format: format as MagicFormat | undefined,
      exclude_colors: typeof normalizedExcludeColors === 'string' ? normalizedExcludeColors : undefined,
      max_cmc: params.max_cmc,
      include_lands: includeLands,
      limit,
      arena_only: arenaOnly,
      color_identity: normalizedColorIdentity
    };
  }

  async execute(args: unknown) {
    try {
      // Validate parameters
      const context = await commanderContext(this.scryfallClient, args, 'synergy');
      const params = this.validateParams(context.args);

      const focusCard = context.card?.name === params.focus_card ? context.card : await this.resolveFocus(params.focus_card);
      return await this.searchCandidates(params, focusCard);
    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      let text: string;
      if (error instanceof ValidationError) {
        text = `Validation error: ${error.message}`;
      } else if (error instanceof RateLimitError) {
        const retry = error.retryAfter ? ` Retry after ${error.retryAfter}s.` : '';
        text = `Rate limit exceeded.${retry} Please wait and try again.`;
      } else if (error instanceof ScryfallAPIError && (error.status === 429 || error.status >= 500)) {
        text = `Scryfall API error: ${error.message}`;
      } else {
        text = `Unexpected error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`;
      }
      return { content: [{ type: 'text', text }], isError: true };
    }
  }

  private async resolveFocus(identifier: string): Promise<ScryfallCard | null> {
    try {
      return await this.scryfallClient.getCard({ identifier });
    } catch (error) {
      // A missing card may be a theme. Other failures must reach the caller.
      if (error instanceof ScryfallAPIError && error.status === 404) return null;
      throw error;
    }
  }

  private async searchCandidates(params: ValidatedSynergyParams, focusCard: ScryfallCard | null) {
    // Build synergy search queries
    const candidates = buildSynergyCandidates(focusCard, params);
    const primaryQueries = this.prioritizeQueries(
      candidates.filter(candidate => !candidate.fallback),
      MAX_PRIMARY_QUERY_CANDIDATES
    );

    // Execute searches with multi-layered strategy
    const filteredPrintings = new Set<string>();
    const primarySearch = await this.searchQueries(
      primaryQueries, params, focusCard, filteredPrintings
    );
    const allResults = primarySearch.results;
    let failedSearches = primarySearch.failedSearches;
    let queryCount = primarySearch.attempted;

    // A long theme must not consume its own fallback budget.
    if (allResults.length === 0 && params.synergy_type !== 'combo') {
      const fallbackCandidates: SynergyQuery[] = focusCard
        ? candidates.filter(candidate => candidate.fallback)
        : getFallbackQueries(params.focus_card, buildBaseQuery(params)).map(query => ({ query, layer: 'thematic' }));
      const fallbackQueries = this.prioritizeQueries(fallbackCandidates, MAX_FALLBACK_QUERY_CANDIDATES);
      const fallbackSearch = await this.searchQueries(
        fallbackQueries, params, focusCard, filteredPrintings
      );
      queryCount += fallbackSearch.attempted;
      allResults.push(...fallbackSearch.results);
      failedSearches += fallbackSearch.failedSearches;
    }

    const finalResults = rankMatches(allResults, focusCard, params);

    return this.formatResponse(params, focusCard, finalResults, queryCount, failedSearches, filteredPrintings);
  }

  private formatResponse(
    params: ValidatedSynergyParams, focusCard: ScryfallCard | null, finalResults: SynergyCard[],
    queryCount: number, failedSearches: number, filteredPrintings: Set<string>
  ) {
    const structuredContent = synergyReport(params, focusCard, finalResults, queryCount, failedSearches, filteredPrintings.size);
    // Format response
    let responseText = `**Synergistic cards for "${params.focus_card}"**`;
    if (params.synergy_type) {
      responseText += ` (${params.synergy_type} synergy)`;
    }
    responseText += ':\n\n';

    if (params.synergy_type === 'combo') {
      responseText += 'Unverified combo candidates only. A match does not establish a complete or infinite loop.\n\n';
      if (!queryCount) {
        responseText += 'No supported combo pattern found. Use a specific card with complementary abilities.';
        return { structuredContent, content: [{ type: 'text', text: responseText }] };
      }
    }

    if (queryCount === 0) {
      responseText += 'No supported search pattern matched the focus card. No candidate search was run. Try a specific ability or theme.';
    } else if (failedSearches === queryCount) {
      return { content: [{ type: 'text', text: 'All candidate searches failed. Please retry.' }], isError: true };
    } else if (finalResults.length === 0) {
      responseText += `No synergistic cards found for "${params.focus_card}"`;
      if (params.format) {
        responseText += ` in ${params.format}`;
      }
      responseText += '. Try adjusting your search criteria or synergy type.';
    } else {
      const searchResponse = {
        object: 'list' as const,
        total_cards: finalResults.length,
        has_more: false,
        data: finalResults
      };
      responseText += formatResultsWithSynergyExplanations(searchResponse, focusCard);
    }

    if (failedSearches > 0) {
      responseText += `\n\n⚠️ Some Scryfall searches failed (${failedSearches}). Results shown are partial.`;
    }

    if (filteredPrintings.size > 0) {
      responseText += `\n\nFiltered ${filteredPrintings.size} cards that did not match legality, Arena, or color-identity constraints.`;
    }

    return {
      structuredContent,
      content: [
        {
          type: 'text',
          text: responseText
        }
      ]
    };
  }

  private prioritizeQueries(queries: SynergyQuery[], maxQueries: number): SynergyQuery[] {
    const unique = new Map<string, SynergyQuery>();
    for (const candidate of queries) {
      const query = candidate.query.trim();
      if (query && !unique.has(query)) unique.set(query, { ...candidate, query });
    }
    // Give each layer a turn, with an extra slot for direct interactions.
    const layers: Record<SynergyQuery['layer'], SynergyQuery[]> = { semantic: [], exact: [], thematic: [] };
    for (const candidate of unique.values()) layers[candidate.layer].push(candidate);
    const ordered: SynergyQuery[] = [];
    const cycle = [layers.semantic, layers.exact, layers.thematic, layers.semantic];
    while (ordered.length < Math.min(unique.size, maxQueries)) {
      for (const layer of cycle) {
        const next = layer.shift();
        if (next) ordered.push(next);
      }
    }
    return ordered.slice(0, maxQueries);
  }

  private async searchQueries(
    queries: SynergyQuery[],
    params: ValidatedSynergyParams,
    focusCard: ScryfallCard | null,
    filteredPrintings: Set<string>
  ): Promise<{ results: SynergyCard[]; attempted: number; failedSearches: number }> {
    const allResults: SynergyCard[] = [];
    const constraints = this.getResultConstraints(params, focusCard);
    const focusName = params.focus_card.toLowerCase();
    let attempted = 0;
    let failedSearches = 0;

    const sampleSize = Math.min(3, params.limit);
    for (const [index, candidate] of queries.entries()) {
      if (index >= sampleSize && allResults.length >= params.limit) {
        break;
      }

      try {
        const perQueryLimit = this.getPerQueryLimit(
          index,
          params.limit,
          allResults.length
        );
        attempted++;
        const results = await this.scryfallClient.searchCards({
          query: candidate.query,
          limit: perQueryLimit,
          order: params.format === 'commander' ? 'edhrec' : 'released'
        });

        this.collectMatches(results.data, candidate, focusCard, focusName, constraints, filteredPrintings, allResults);
      } catch (error) {
        currentRequestSignal()?.throwIfAborted();
        if (
          error instanceof RateLimitError ||
          (error instanceof ScryfallAPIError && (error.status === 429 || error.status >= 500))
        ) {
          throw error;
        }
        failedSearches += 1;
        continue;
      }
    }

    return {
      results: allResults, attempted,
      failedSearches
    };
  }

  private collectMatches(
    cards: ScryfallCard[], candidate: SynergyQuery, focus: ScryfallCard | null, focusName: string,
    constraints: ReturnType<FindSynergisticCardsTool['getResultConstraints']>,
    filtered: Set<string>, selected: SynergyCard[]
  ): void {
    for (const card of cards) {
      if (focus && isSameLogicalCard(card, focus)) continue;
      if (card.name.toLowerCase() === focusName) continue;
      if (!this.matchesResultConstraints(card, constraints)) {
        filtered.add(card.id);
        continue;
      }
      if (candidate.matchesPartner && !candidate.matchesPartner(card)) continue;
      if (selected.some(result => isSameLogicalCard(result, card))) continue;
      const match: SynergyCard = {
        ...card,
        _synergy_layer: candidate.layer,
        _synergy_query: candidate.query,
        _combo_reason: candidate.reason,
      };
      copyPriceObservation(card, match);
      selected.push(match);
    }
  }

  private getPerQueryLimit(
    queryIndex: number,
    targetUniqueResults: number,
    currentUniqueResults: number
  ): number {
    if (queryIndex === 0) {
      return Math.min(targetUniqueResults + 5, 20);
    }

    const remaining = Math.max(0, targetUniqueResults - currentUniqueResults);
    return Math.min(Math.max(5, remaining + 4), targetUniqueResults + 5);
  }

  private getResultConstraints(
    params: ValidatedSynergyParams,
    focusCard: ScryfallCard | null
  ): {
    format?: MagicFormat;
    arenaOnly: boolean;
    colorIdentity?: string;
  } {
    return {
      format: params.format,
      arenaOnly: params.arena_only,
      colorIdentity: resolveColorIdentityConstraint(params, focusCard),
    };
  }

  private matchesResultConstraints(
    card: SynergyCard,
    constraints: { format?: MagicFormat; arenaOnly: boolean; colorIdentity?: string }
  ): boolean {
    if (constraints.format && card.legalities?.[constraints.format] !== 'legal') {
      return false;
    }

    if (constraints.arenaOnly && !card.games?.includes('arena')) {
      return false;
    }

    return fitsIdentity(card, constraints.colorIdentity);
  }
}

function synergyReport(
  params: ValidatedSynergyParams, focus: ScryfallCard | null, results: SynergyCard[],
  queries: number, failed: number, filtered: number
) {
  const focusText = focus ? cardOracleText(focus).toLowerCase() : '';
  const cards = Object.values(groupByLayer(results)).flat().map(card => ({
    ...deckCard(card), layer: card._synergy_layer ?? 'thematic', query: card._synergy_query,
    evidence: generateSynergyExplanation(card, focusText, cardOracleText(card).toLowerCase()),
  }));
  const warnings: string[] = [];
  if (params.synergy_type === 'combo') warnings.push('Unverified combo candidates only. No loop has been established.');
  if (!queries) warnings.push('No supported search pattern. No search was run.');
  if (failed) warnings.push('Some searches failed. Results are partial.');
  return {
    cards, warnings, recommendations: cards.map(card => card.name), focus_card: params.focus_card,
    focus: focus ? deckCard(focus) : undefined, query_count: queries, failed_searches: failed, filtered_printings: filtered,
  };
}

// Preserve query diversity and upstream order as tie breakers within a fit level.
function rankMatches(results: SynergyCard[], focus: ScryfallCard | null, params: ValidatedSynergyParams) {
  const ordered = diversifyResults(results, results.length);
  if (!focus || (params.synergy_type && !['mechanic', 'archetype'].includes(params.synergy_type))) {
    return ordered.slice(0, params.limit);
  }
  const profile = synergyProfile(focus);
  const ranked = ordered.map(card => {
    const candidate = synergyProfile(card);
    const reasons = [
      ...supportFor(profile, candidate).map(label => 'Supports ' + focus.name + ' with ' + label + '.'),
      ...supportFor(candidate, profile).map(label => 'Uses ' + label + ' from ' + focus.name + '.'),
    ];
    if (reasons.length) {
      card._synergy_layer = 'semantic';
      const warning = candidate.cautions.length ? ' Check ' + candidate.cautions.join(', ') + '.' : '';
      card._fit_reason = reasons.join(' ') + warning;
    }
    return { card, score: reasons.length };
  });
  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, params.limit).map(row => row.card);
}
