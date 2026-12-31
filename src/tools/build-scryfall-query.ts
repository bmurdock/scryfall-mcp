import { currentRequestSignal } from '../services/request-context.js';
/**
 * @fileoverview Build Scryfall Query Tool
 * 
 * This MCP tool converts natural language requests into optimized Scryfall
 * search queries with explanations and alternatives.
 */

import { ScryfallClient } from '../services/scryfall-client.js';
import type { ToolResponse } from '../types/mcp-registry.js';
import { queryOutput } from '../types/tool-outputs.js';
import { NaturalLanguageParser } from '../natural-language/parser.js';
import { QueryBuilderEngine } from '../natural-language/query-builder.js';
import { ConceptExtractor } from '../natural-language/concept-extractor.js';
import { validateBuildQueryParams } from '../utils/validators.js';
import { 
  ValidationError, 
  ScryfallAPIError,
  BuildQueryParams,
  QUERY_FORMATS
} from '../types/mcp-types.js';
import { 
  ParsedQuery, 
  BuildResult 
} from '../natural-language/types.js';

/**
 * MCP Tool for converting natural language to Scryfall queries
 */
export class BuildScryfallQueryTool {
  readonly name = 'build_scryfall_query';
  readonly outputSchema = queryOutput;
  readonly description = 'Convert natural language requests into optimized Scryfall search queries with explanations and alternatives';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      natural_query: {
        type: 'string',
        description: 'Natural language description of what you want to find (e.g., "red creatures under $5 for aggressive decks", "blue counterspells in modern")',
        minLength: 1,
        maxLength: 500
      },
      format: {
        type: 'string',
        enum: [...QUERY_FORMATS],
        description: 'Magic format to restrict search to (optional)'
      },
      optimize_for: {
        type: 'string',
        enum: ['precision', 'recall', 'discovery', 'budget'],
        default: 'precision',
        description: 'Preferred alternative search strategy: precision (fewer, more relevant results), recall (broader search), discovery (interesting cards), budget (cost-effective)'
      },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: 175,
        default: 20,
        description: 'Result limit in the search example and threshold for optional narrower suggestions'
      },
      price_budget: {
        type: 'object',
        properties: {
          max: {
            type: 'number',
            minimum: 0,
            description: 'Maximum price per card'
          },
          currency: {
            type: 'string',
            enum: ['usd', 'eur', 'tix'],
            default: 'usd',
            description: 'Currency for price constraints'
          }
        },
        required: ['max'],
        description: 'Price constraints for the search'
      },
      include_alternatives: {
        type: 'boolean',
        default: true,
        description: 'Whether to include alternative query suggestions'
      },
      explain_mapping: {
        type: 'boolean',
        default: true,
        description: 'Whether to include detailed explanation of natural language to Scryfall mapping'
      },
      test_query: {
        type: 'boolean',
        default: false,
        description: 'Test the primary query and at most one visible alternative when results are empty or numerous'
      }
    },
    required: ['natural_query']
  };

  constructor(
    private readonly scryfallClient: ScryfallClient,
    private readonly parser = new NaturalLanguageParser(),
    private readonly conceptExtractor = new ConceptExtractor(),
    private readonly queryBuilder = new QueryBuilderEngine(new ConceptExtractor(), scryfallClient)
  ) {}

  async execute(args: unknown): Promise<ToolResponse> {
    try {
      // Validate input parameters
      const params = validateBuildQueryParams(args);
      
      // Sanitize natural language input (using a more permissive approach for natural language)
      const sanitizedQuery = params.natural_query.trim()
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1F\x7F-\x9F]/g, ' ') // Remove control characters
        .substring(0, 500); // Enforce max length
      
      if (!sanitizedQuery) {
        throw new ValidationError('Natural query cannot be empty after sanitization');
      }
      
      // Parse natural language
      const parsed = this.parser.parse(sanitizedQuery, {
        targetFormat: params.format,
        optimizationStrategy: params.optimize_for,
        maxResults: params.max_results
      });
      
      const fallback = applyKeywordFallback(parsed, sanitizedQuery, this.parser);

      // A structured filter can supply the entire primary query. In that case
      // the preference is the only natural language we could interpret.
      if (parsed.confidence === 0 && parsed.preferred && (params.format || params.price_budget)) {
        parsed.confidence = parsed.unmatched?.length ? Math.min(0.45, parsed.preferred.confidence) : parsed.preferred.confidence;
      }
      if (parsed.confidence < 0.3) {
        return this.handleLowConfidenceParsing(parsed, params);
      }
      
      // Build Scryfall query
      const buildOptions = {
        optimize_for: params.optimize_for,
        format: params.format,
        max_results: params.max_results,
        price_budget: params.price_budget,
        test_query: params.test_query && (!parsed.unmatched?.length || !!fallback),
        include_alternatives: params.include_alternatives && !fallback,
      };
      
      const buildResult = await this.queryBuilder.build(parsed, buildOptions);
      if (fallback) buildResult.preferenceWarning = fallback;
      const testResult = params.test_query ? (buildResult.testSummary ?? null) : null;
      
      // Format response
      const responseText = this.formatResponse(
        buildResult,
        testResult,
        params,
        parsed,
        fallback
      );
      
      return {
        structuredContent: {
          status: parsed.unmatched?.length ? 'partial' : 'generated', query: buildResult.query,
          confidence: parsed.confidence, unmatched: parsed.unmatched ?? [],
          tested: !!testResult, total_cards: testResult?.total_cards,
          alternatives: buildResult.alternatives.map(item => item.query), warning: buildResult.preferenceWarning,
        },
        content: [{
          type: 'text',
          text: responseText
        }]
      };

    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      return this.handleError(error);
    }
  }
  
  /**
   * Format the complete response
   */
  private formatResponse(
    buildResult: BuildResult,
    testResult: BuildResult["testSummary"] | null,
    params: BuildQueryParams,
    parsed: ParsedQuery,
    fallback?: string
  ): string {
    let response = `**Generated Scryfall Query:**\n\`${buildResult.query}\`\n\n`;
    
    if (fallback) response += '**Partial interpretation.** ' + (params.test_query ? '' : 'No search was run. ');
    if (parsed.unmatched?.length && !fallback) {
      response += '**Partial interpretation.** Unmapped words include “' + parsed.unmatched.join(' ') +
        '”. Clarify these constraints before searching. No search was run.\n\n';
    } else if (testResult) {
      response += `**Query Test Results:**\n`;
      const totalCards = testResult.total_cards;
      response += `Primary search returned ${totalCards} cards\n`;
      
      if (totalCards === 0) {
        response += `⚠️ No results found. Consider broadening your search.\n`;
      } else if (totalCards > params.max_results * 5) {
        response += `⚠️ Many results (${totalCards}). Consider adding more constraints.\n`;
      } else {
        response += `✨ Good result count for exploration.\n`;
      }
      response += '\n';
    } else if (params.test_query) {
      response += 'Primary verification unavailable. The generated query is unverified.\n\n';
    }

    // Add explanation if requested
    if (params.explain_mapping) {
      response += `**Explanation:**\n${buildResult.explanation}\n\n`;
      
      const original = this.formatConceptMapping(parsed);
      if (original) response += '**Natural Language Mapping:**\n' + original + '\n\n';
    }

    const confidence = parsed.confidence >= 0.8 ? 'high' : parsed.confidence >= 0.5 ? 'moderate' : 'low';
    response += 'Parsing confidence (heuristic): ' + confidence + '. ';
    response += 'This describes interpretation only.';
    if (!params.test_query && !parsed.unmatched?.length) response += ' No search was run.';
    response += '\n\n';

    if (buildResult.preferenceWarning) response += buildResult.preferenceWarning + '\n\n';
    if (parsed.unmatched?.length) return response;

    // Add alternatives if requested
    if (params.include_alternatives && buildResult.alternatives.length > 0) {
      response += `**Alternative Queries:**\n`;
      for (const alt of buildResult.alternatives) {
        const verification = alt.testSummary ? ' — ' + alt.testSummary.total_cards + ' cards'
          : alt.verificationFailed ? ' — verification unavailable' : ' — untested';
        response += '• `' + alt.query + '` - ' + alt.description + verification + '\n';
      }
      response += '\n';
    }
    
    // Add usage instructions
    response += `**Usage:**\n`;
    response += `You can now use this query with the \`search_cards\` tool:\n`;
    response += `\`\`\`json\n`;
    response += `{\n`;
    response += `  "tool": "search_cards",\n`;
    response += `  "arguments": {\n`;
    response += `    "query": ${JSON.stringify(buildResult.query)},\n`;
    response += `    "limit": ${params.max_results}\n`;
    response += `  }\n`;
    response += `}\n`;
    response += `\`\`\`\n`;
    
    return response;
  }
  
  /**
   * Format concept mapping for display
   */
  private formatConceptMapping(parsed: ParsedQuery): string {
    const mappings: string[] = [];
    
    if (parsed.colors.length > 0) {
      const colorDescs = parsed.colors.map(c => {
        const colorNames = c.multicolor ? 'multicolor' : c.colorless ? 'colorless' :
          c.colors.map(color => this.getColorName(color)).join(c.anyOf ? ' or ' : ', ');
        const type = c.negation ? 'not' : c.exact || c.exclusive ? 'exactly' : c.inclusive ? 'including' : 'any';
        return `${type} ${colorNames}`;
      });
      mappings.push(`• Colors: ${colorDescs.join('; ')}`);
    }
    
    if (parsed.types.length > 0) {
      const types = parsed.types.map(t => t.type || t.supertype || t.function).join(', ');
      mappings.push(`• Types: ${types}`);
    }
    
    if (parsed.archetypes.length > 0) {
      const archetypes = parsed.archetypes.map(a => a.name).join(', ');
      mappings.push(`• Archetypes: ${archetypes}`);
    }
    
    if (parsed.priceConstraints.length > 0) {
      const prices = parsed.priceConstraints.map(p => {
        if (p.estimated) return (p.condition ?? 'qualitative') + ' (no amount specified)';
        if (p.max !== undefined && p.min !== undefined) {
          return `${p.min}-${p.max} ${p.currency.toUpperCase()}`;
        } else if (p.max !== undefined) {
          return `${p.strictMax ? 'under' : 'at most'} ${p.max} ${p.currency.toUpperCase()}`;
        } else if (p.min !== undefined) {
          return `${p.strictMin ? 'over' : 'at least'} ${p.min} ${p.currency.toUpperCase()}`;
        }
        return '';
      }).filter(p => p);
      mappings.push(`• Price: ${prices.join(', ')}`);
    }
    
    if (parsed.formats.length > 0) {
      const formats = parsed.formats.map(f => (f.negation ? 'not ' : '') + f.name).join(parsed.formats[0].anyOf ? ' or ' : ' and ');
      mappings.push(`• Formats: ${formats}`);
    }
    
    return mappings.join('\n');
  }
  
  /**
   * Get color name from single letter code
   */
  private getColorName(code: string): string {
    const colorMap = new Map([
      ['w', 'white'], ['u', 'blue'], ['b', 'black'], 
      ['r', 'red'], ['g', 'green'], ['c', 'colorless']
    ]);
    
    return colorMap.get(code) || code;
  }
  
  /**
   * Handle low confidence parsing
   */
  private handleLowConfidenceParsing(parsed: ParsedQuery, params: BuildQueryParams) {
    let response = `**⚠️ Low Confidence Parsing**\n\n`;
    response += `I had difficulty understanding your natural language query "${params.natural_query}".\n\n`;
    response += `**What I understood:**\n`;
    response += this.formatConceptMapping(parsed);
    response += '\n\n';
    
    if (parsed.ambiguities.length > 0) {
      response += `**Ambiguities detected:**\n`;
      for (const ambiguity of parsed.ambiguities) {
        response += `• ${ambiguity.description}\n`;
      }
      response += '\n';
    }
    
    response += `**Suggestions:**\n`;
    response += `• Try using more specific terms (e.g., "red creatures" instead of "red cards")\n`;
    response += `• Include format information (e.g., "in modern" or "for commander")\n`;
    response += `• Be more explicit about constraints (e.g., "under $10" or "with power 3 or greater")\n`;
    response += `• Use Magic terminology (e.g., "instant", "sorcery", "planeswalker")\n\n`;
    
    response += `**Examples of well-understood queries:**\n`;
    response += `• "red aggressive creatures under $5 for modern"\n`;
    response += `• "blue counterspells in standard format"\n`;
    response += `• "legendary artifacts that produce mana for commander"\n`;
    response += `• "white removal spells under $10"\n`;
    
    return {
      structuredContent: {
        status: 'unrecognized', unmatched: parsed.unmatched ?? [], confidence: parsed.confidence, tested: false,
      },
      content: [{
        type: 'text',
        text: response
      }]
    };
  }
  
  /**
   * Handle errors during execution
   */
  private handleError(error: unknown) {
    if (error instanceof ValidationError) {
      return {
        content: [{
          type: 'text',
          text: `**Validation Error:**\n${error.message}\n\nPlease check your parameters and try again.`
        }],
        isError: true
      };
    }
    
    if (error instanceof ScryfallAPIError) {
      return {
        content: [{
          type: 'text',
          text: `**Scryfall API Error:**\n${error.message}\n\nThe query generation succeeded, but testing failed. The generated query may still be valid.`
        }],
        isError: true
      };
    }
    
    // Generic error
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    return {
      content: [{
        type: 'text',
        text: `**Error:**\n${errorMessage}\n\nPlease try again with a different query.`
      }],
      isError: true
    };
  }
}

// Only add literal terms from a known vocabulary. Arbitrary unmatched text
// can contain exclusions, preferences or Scryfall syntax.
const fallbackKeywords = new Set([
  'infect', 'ninjutsu', 'toxic', 'proliferate', 'afflict', 'annihilator', 'goad', 'surveil',
  'trample', 'haste', 'flying', 'vigilance', 'lifelink', 'deathtouch', 'hexproof', 'menace',
]);

function applyKeywordFallback(parsed: ParsedQuery, text: string, parser: NaturalLanguageParser) {
  if (!parsed.unmatched?.length || parsed.preferred || parsed.ambiguities.length) return;

  // Only a positive, complete phrase may be tested. Reparse the source
  // independently so the recipient of a grant never becomes a type filter.
  const phrase = /^((?:(?:white|blue|black|red|green)(?: or (?:white|blue|black|red|green))? )?(?:cards?|creatures?|artifacts?|enchantments?|instants?|sorceries|lands?)) (with|that (?:give|grant)s? (?:your |target )?creatures?) ([a-z]+)[?.]?$/i.exec(text);
  if (!phrase) return;
  const keyword = phrase[3].toLowerCase();
  if (!fallbackKeywords.has(keyword)) return;
  const base = parser.parse(phrase[1], parsed.context);
  if (base.unmatched?.length || base.ambiguities.length) return;
  const grant = phrase[2].toLowerCase() !== 'with';
  const terms = grant
    ? ['gain', 'gains', 'have', 'has'].map(verb => ({ ability: verb + ' ' + keyword, choiceGroup: -1, confidence: 0.45 }))
    : [{ ability: keyword, confidence: 0.45 }];
  Object.assign(parsed, base, { unmatched: parsed.unmatched, abilities: [...base.abilities, ...terms], confidence: 0.45 });
  return 'Oracle text fallback for ' + keyword + '. Review the matches for the intended effect.';
}
