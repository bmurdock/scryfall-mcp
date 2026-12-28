import { ConceptMapping } from '../types.js';

export const NUMERIC_OPERATORS = new Set(['cmc', 'pow', 'tou', 'usd', 'eur', 'tix']);

// A single player choice can contain both abilities and text phrases.
// Preserve each term's operator when assembling and comparing the choices.
export function clauseFamily(operator: string) {
  return operator === 'kw' ? 'o' : operator;
}

// Each clause is required. Within a clause, any one of its choices suffices.
// Keep the same grouping when rendering Scryfall syntax and human explanations.
export function clauses(mappings: ConceptMapping[]): ConceptMapping[][] {
  const groups = new Map<string, ConceptMapping[]>();
  const result: ConceptMapping[][] = [];
  for (const m of mappings) {
    if (m.alternatives) {
      const choices = m.alternatives.map(value => ({ ...m, value, alternatives: undefined }));
      if (m.negation) result.push(...choices.map(choice => [choice]));
      else result.push(choices);
    } else if (!m.negation && !m.conjunction &&
        (['t', 'o', 'f', 'is'].includes(clauseFamily(m.operator)) || (m.operator === 'function' && m.source === 'inferred'))) {
      const key = choiceKey(m);
      if (!groups.has(key)) {
        const group: ConceptMapping[] = [];
        groups.set(key, group);
        result.push(group);
      }
      groups.get(key)!.push(m);
    } else {
      result.push([m]);
    }
  }
  return result;
}

// A preferred disjunction narrows the required one, even with shared values.
export function choiceKey(m: ConceptMapping): string {
  return [clauseFamily(m.operator), m.preference ? 'preferred' : 'required', m.source, m.choiceGroup].join(':');
}

export function buildBaseQuery(mappings: ConceptMapping[]): string {
  const multipleOracleTerms = mappings.filter(m => clauseFamily(m.operator) === 'o').length > 1;
  return clauses(mappings).map(group => {
    const tokens = group.map(({ operator, value, comparison, negation }) => {
      const prefix = negation ? '-' : '';
      const join = comparison ?? (NUMERIC_OPERATORS.has(operator) ? '=' : ':');
      const quote = clauseFamily(operator) === 'o' && (multipleOracleTerms || /\s/.test(value));
      // Group these with other type choices, but use Scryfall's categories instead of type-line text.
      const field = operator === 't' && (value === 'spell' || value === 'permanent') ? 'is' : operator;
      return prefix + field + join + (quote ? JSON.stringify(value) : value);
    });
    return tokens.length > 1 ? '(' + tokens.join(' OR ') + ')' : tokens[0];
  }).join(' ');
}
