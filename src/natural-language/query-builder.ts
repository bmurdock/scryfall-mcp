import { ParsedQuery, ConceptMapping, BuildOptions, BuildResult } from './types.js';
import { ConceptExtractor } from './concept-extractor.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { ValidationError } from '../types/mcp-types.js';
import { buildBaseQuery } from './query-builder/query-assembly.js';
import { generateAlternatives, verifyQuery } from './query-builder/query-optimization.js';
import { generateExplanation } from './query-builder/query-explanations.js';

export class QueryBuilderEngine {
  constructor(
    private readonly conceptExtractor: ConceptExtractor,
    private readonly scryfallClient: ScryfallClient
  ) {}

  async build(parsed: ParsedQuery, options: BuildOptions): Promise<BuildResult> {
    const mappings = this.conceptExtractor.collectMappings(parsed);
    const required = mappings.filter(m => !m.preference &&
      !(options.price_budget && m.source === 'inferred' && ['usd', 'eur', 'tix'].includes(m.operator)));
    const preferences = mappings.filter(m => m.preference &&
      (m.source !== 'inferred' || !required.some(r => r.operator === m.operator)));
    const structured = { source: 'structured', confidence: 1, conjunction: true } as const;
    if (options.format) {
      required.push({ ...structured, operator: 'f', value: options.format });
    }
    if (options.price_budget) {
      const { currency, max } = options.price_budget;
      required.push({ ...structured, operator: currency, value: String(max), comparison: '<=' });
    }

    // A standalone archetype can only offer a heuristic starting point.
    const inferredOnly = !required.length && preferences.length > 0;
    const primary = this.conceptExtractor.resolveConflicts(inferredOnly ? preferences : required);
    const query = buildBaseQuery(primary);
    if (!query) throw new ValidationError('Specify a card property or format to search for.');

    let preferred: ConceptMapping[] | undefined;
    let preferenceWarning: string | undefined;
    if (!inferredOnly && preferences.length && options.include_alternatives !== false) {
      try {
        preferred = this.conceptExtractor.resolveConflicts([...required, ...preferences]);
      } catch (error) {
        // An incompatible suggestion must never defeat a required constraint.
        if (!(error instanceof ValidationError)) throw error;
        if (parsed.preferred) preferenceWarning = 'The preference is incompatible with the required filters and was omitted.';
      }
    }
    const testSummary = options.test_query ? await verifyQuery(this.scryfallClient, query) : undefined;
    const alternatives = options.include_alternatives === false ? [] :
      generateAlternatives(primary, options, preferred, testSummary?.total_cards);
    const first = alternatives[0];
    if (testSummary && first && (first.type === 'broadening' || first.type === 'narrowing')) {
      first.testSummary = await verifyQuery(this.scryfallClient, first.query, true);
      first.verificationFailed = !first.testSummary;
    }

    return {
      query,
      explanation: (inferredOnly ? 'Heuristic starting point. ' : '') + generateExplanation(primary),
      preferenceWarning,
      alternatives,
      testSummary,
    };
  }
}
