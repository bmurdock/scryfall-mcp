import { QUERY_FORMATS, ValidationError } from '../../types/mcp-types.js';
import { FormatConcept } from '../types.js';

// Consume the entire compound name before looking for either constituent.
const formats = new RegExp('\\b(?:(?:standard|historic)[ -]+brawl|edh|timeless|' + QUERY_FORMATS.join('|') + ')\\b', 'gi');

export class FormatPatternEngine {
  extract(text: string, matched?: Set<string>): FormatConcept[] {
    const concepts: FormatConcept[] = [];
    let previousEnd = 0;
    let connector: string | undefined;
    for (const match of text.toLowerCase().matchAll(formats)) {
      const token = match[0].replace(/[ -]/g, '');
      const name = token === 'historicbrawl' ? 'brawl' : token === 'edh' ? 'commander' : token;
      const between = text.slice(previousEnd, match.index);
      const negative = between.match(/\b(?:no|not|except|excluding|without|non[- ]|not legal in)\s*$/i)?.[0] ?? '';
      const negation = !!negative;
      matched?.add(negative + match[0]);
      if (previousEnd && between.trim() === 'or') matched?.add('or ' + match[0]);
      previousEnd = match.index + match[0].length;
      if (concepts.some(c => c.name === name && c.negation === negation)) continue;
      if (concepts.length) {
        const join = between.match(/\b(and|or)\b/gi)?.at(-1)?.toLowerCase() ?? (negation ? 'and' : undefined);
        if (!join || (connector && connector !== join) ||
            (join === 'or' && (negation || concepts.some(c => c.negation)))) {
          throw new ValidationError('Ambiguous formats. Specify formats joined by “and” for all or “or” for any.');
        }
        connector = join;
      }
      concepts.push({ name, negation, confidence: token === 'edh' ? 0.98 : 0.95 });
    }
    return connector === 'or' ? concepts.map(c => ({ ...c, anyOf: true })) : concepts;
  }
}
