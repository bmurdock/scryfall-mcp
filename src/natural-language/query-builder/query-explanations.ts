import { ConceptMapping } from '../types.js';
import { formatPriceAmount } from '../../utils/formatters.js';
import { clauses } from './query-assembly.js';

const colorNames = new Map([
  ['w', 'white'], ['u', 'blue'], ['b', 'black'], ['r', 'red'], ['g', 'green'],
  ['c', 'colorless'], ['m', 'multicolor']
]);

export function generateExplanation(mappings: ConceptMapping[]): string {
  return clauses(mappings).map(group => {
    const { operator, comparison, source } = group[0];
    if (group.some(m => m.operator === 'kw') && group.some(m => m.operator === 'o')) {
      return group.map(m => (m.operator === 'kw' ? 'with ' : 'mentioning ') + m.value).join(' or ');
    }
    const values = group.map(m => {
      const value = operator === 'c'
        ? [...m.value].map(c => colorNames.get(c) ?? c).join(' and ')
        : m.value;
      return (m.negation ? 'not ' : '') + (operator === 'c' && comparison === '=' ? 'exactly ' : '') + value;
    }).join(' or ');
    switch (operator) {
      case 'c': return 'Cards that are ' + values;
      case 't': return values + ' cards';
      case 'f': return group[0].negation ? 'exclude ' + group[0].value + ' legality' : 'legal in ' + values + ' format';
      case 'mana': return 'mana cost ' + values;
      case 'usd': case 'eur': case 'tix':
        return (source === 'inferred' ? 'estimated threshold, ' : '') + 'priced ' + comparison + formatPriceAmount(values, operator);
      case 'cmc': case 'pow': case 'tou': return operator + ' ' + comparison + values;
      case 'kw': return group[0].negation ? 'without ' + group[0].value : 'with ' + values;
      case 'function': case 'o': return group[0].negation ? 'without ' + group[0].value : 'with ' + values + ' effects';
      default: return operator + ' ' + values;
    }
  }).join(' and ');
}
