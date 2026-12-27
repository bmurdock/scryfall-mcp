import { ScryfallClient } from '../../services/scryfall-client.js';
import { mcpLogger } from '../../services/logger.js';
import { currentRequestSignal } from '../../services/request-context.js';
import { AlternativeQuery, BuildOptions, ConceptMapping, QueryTestSummary } from '../types.js';
import { buildBaseQuery } from './query-assembly.js';

const relatedTypes = new Map([
  ['creature', 'planeswalker'], ['instant', 'sorcery'], ['sorcery', 'instant'],
  ['artifact', 'enchantment'], ['enchantment', 'artifact']
]);

function suggestion(operator: string, value: string, comparison?: ConceptMapping['comparison']): ConceptMapping {
  return { operator, value, comparison, source: 'default', preference: true, confidence: 0 };
}

export function generateAlternatives(
  primary: ConceptMapping[],
  options: BuildOptions,
  preferred: ConceptMapping[] | undefined,
  count?: number
): AlternativeQuery[] {
  const candidates: AlternativeQuery[] = [];
  const seen = new Set([buildBaseQuery(primary)]);
  const add = (terms: ConceptMapping[], type: AlternativeQuery['type'], description: string) => {
    const query = buildBaseQuery(terms);
    if (!query || seen.has(query)) return;
    seen.add(query);
    candidates.push({ query, type, description });
  };
  const price = (m: ConceptMapping) => ['usd', 'eur', 'tix'].includes(m.operator);
  const hasPrice = primary.some(price);
  const hasFormat = primary.some(m => m.operator === 'f');

  // Never rewrite a negative term, a structured restriction or a price with
  // a same-currency structured ceiling. Preserve exact decimal amounts.
  if (count === 0) {
    const relaxed = primary.map(m => {
      if (m.negation || m.source === 'structured') return m;
      if (m.operator === 'cmc' && m.comparison === '=') return { ...m, comparison: '<=' as const };
      if (m.operator === 'pow' && m.comparison === '>=' && Number(m.value) > 0) {
        return { ...m, value: String(Number(m.value) - 1) };
      }
      if (price(m) && options.price_budget?.currency !== m.operator &&
          (m.comparison === '<=' || m.comparison === '<') && Number(m.value) > 0) {
        return { ...m, value: String(Number(m.value) * 2) };
      }
      return m;
    });
    add(relaxed, 'broadening', 'Broader alternative after zero matches. Relaxes ' +
      primary.filter((m, i) => m !== relaxed[i]).map(m => buildBaseQuery([m])).join(', '));
  }
  if (count !== undefined && count > (options.max_results ?? 20) * 10) {
    const filters = [];
    if (!hasFormat) filters.push(suggestion('f', 'modern'));
    if (!hasPrice) filters.push(suggestion('usd', '20', '<='));
    add([...primary, ...filters], 'narrowing', 'Narrower alternative. Adds ' + buildBaseQuery(filters));
  }
  if (preferred) add(preferred, 'optimization', 'Alternative with requested or inferred preferences');

  const strategies = new Set([options.optimize_for, 'recall', 'budget', 'discovery', 'precision']);
  for (const strategy of strategies) {
    if (strategy === 'recall') {
      const type = primary.find(m => m.operator === 't' && !m.negation && relatedTypes.has(m.value));
      if (type) {
        const related = relatedTypes.get(type.value)!;
        if (!primary.some(m => m.operator === 't' && m.value === related)) {
          const expanded = primary.flatMap(m => {
            if (m !== type) return [m];
            return m.conjunction ? [{ ...m, alternatives: [m.value, related] }] : [m, { ...m, value: related }];
          });
          add(expanded,
            'optimization', 'Broader alternative. Allows ' + related + ' in place of ' + type.value);
        }
      }
    } else if (strategy === 'budget' && !hasPrice) {
      add([...primary, suggestion('usd', '5', '<=')], 'optimization', 'Narrower budget alternative. Adds a $5 ceiling');
    } else if (strategy === 'discovery') {
      add([...primary, ...['unique', 'reserved', 'promo'].map(v => suggestion('is', v))],
        'optimization', 'Narrower discovery alternative. Requires unique, reserved or promotional cards');
    } else if (strategy === 'precision' && !hasFormat) {
      add([...primary, ...['standard', 'modern', 'commander'].map(v => suggestion('f', v))],
        'optimization', 'Narrower alternative. Limits legality to Standard, Modern or Commander');
    }
  }
  return candidates.slice(0, 3);
}

export async function verifyQuery(
  client: ScryfallClient, query: string, alternative = false
): Promise<QueryTestSummary | undefined> {
  const signal = currentRequestSignal();
  signal?.throwIfAborted();
  try {
    const result = await client.searchCards({ query, limit: 1 });
    signal?.throwIfAborted();
    return { total_cards: result.total_cards ?? result.data.length, has_more: result.has_more ?? false };
  } catch (error) {
    signal?.throwIfAborted();
    mcpLogger.warn(
      { operation: alternative ? 'adjusted_query_test' : 'query_test', error: error instanceof Error ? error.message : String(error) },
      alternative ? 'Adjusted query testing failed' : 'Query testing failed'
    );
    return undefined;
  }
}
