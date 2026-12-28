/**
 * @fileoverview Natural Language Parser for Scryfall Query Building
 * 
 * This module coordinates all pattern recognition engines to parse natural
 * language queries into structured concepts that can be converted to Scryfall
 * search syntax.
 */

import { ValidationError } from '../types/mcp-types.js';
import { 
  ParsedQuery, 
  QueryContext, 
  Ambiguity,
  ColorConcept,
  ManaCostConcept,
  StatConcept
} from './types.js';
import { ColorPatternEngine } from './extractors/color-extractor.js';
import { ArchetypePatternEngine } from './extractors/archetype-extractor.js';
import { PricePatternEngine } from './extractors/price-extractor.js';
import { TypePatternEngine } from './extractors/type-extractor.js';
import { FormatPatternEngine } from './extractors/format-extractor.js';

const MANA_VALUE_SUBJECT = '(?:cmc|mana cost|mana value|costs?)';
const NUMERIC_SUBJECT = new RegExp(
  '\\b(?:power|toughness|price[ds]?|budget|cheap|affordable|inexpensive|' + MANA_VALUE_SUBJECT + ')(?=\\s|\\d)', 'iu'
);

type ExtractedConcepts = Omit<ParsedQuery, 'confidence' | 'ambiguities' | 'context'>;
type SupplementalConcepts = Pick<
  ExtractedConcepts,
  'keywords' | 'abilities' | 'mechanics' | 'manaCost' | 'powerToughness'
>;
type DeferredConcepts = Pick<
  ExtractedConcepts,
  'legality' | 'deckRoles' | 'strategies' | 'sets' | 'rarity' | 'timeConstraints' | 'namePatterns' | 'flavorText' | 'artist'
>;

/**
 * Main natural language parser that coordinates all extraction engines
 */
export class NaturalLanguageParser {
  private readonly colorEngine = new ColorPatternEngine();
  private readonly typeEngine = new TypePatternEngine();
  private readonly archetypeEngine = new ArchetypePatternEngine();
  private readonly priceEngine = new PricePatternEngine();
  private readonly formatEngine = new FormatPatternEngine();
  
  /**
   * Parse natural language query into structured concepts
   */
  parse(naturalQuery: string, context?: QueryContext): ParsedQuery {
    // A clearly marked trailing preference is separate from mandatory text.
    const parts = naturalQuery.split(/\b(?:preferably|ideally|prefer)\b/i);
    if (parts.length > 2 || (parts[1] && /\b(?:must|required|but)\b/i.test(parts[1]))) {
      throw new ValidationError('Separate required filters from a single trailing “preferably …” clause.');
    }
    const preferred = parts[1] ? this.parse(parts[1]) : undefined;
    const { text, manaSymbols } = this.extractSpecificCost(parts[0]);
    const cleanedText = this.preprocessText(text);
    const matched = new Set<string>();
    const colors = this.colorEngine.extract(cleanedText, matched);
    const types = this.typeEngine.extract(cleanedText, matched);
    const subtypes = this.typeEngine.extractSubtypes(cleanedText, matched);
    const archetypes = this.archetypeEngine.extract(cleanedText.replace(/\bmana value\b/g, ' '), matched);
    const priceConstraints = this.priceEngine.extract(cleanedText, matched);
    const formats = this.formatEngine.extract(cleanedText, matched);
    const supplementalConcepts = this.extractSupplementalConcepts(cleanedText, matched);
    const deferredConcepts = this.createDeferredConcepts();
    
    // Resolve conflicts and calculate confidence
    const resolved = this.resolveConflicts({
      colors,
      types,
      subtypes,
      archetypes,
      priceConstraints,
      formats,
      ...supplementalConcepts,
      ...deferredConcepts
    });
    
    const unmatched = this.unmatchedTerms(cleanedText, matched, resolved);
    if (preferred?.unmatched) unmatched.push(...preferred.unmatched);
    const confidence = Math.max(manaSymbols ? 0.8 : 0, this.calculateOverallConfidence(resolved));
    return {
      ...resolved,
      preferred,
      manaSymbols,
      unmatched,
      confidence: unmatched.length ? Math.min(0.45, confidence) : confidence,
      ambiguities: this.detectAmbiguities(resolved),
      context: context || {}
    };
  }

  // Track words actually recognized by the extractors, including overlapping
  // alternatives ("red or blue", "flying or trample"). A strong match on
  // "creatures" tells us nothing about the rest of the player's constraints.
  private unmatchedTerms(text: string, matched: Set<string>, parsed: ParsedQuery): string[] {
    const remainder = text.split('');
    for (const phrase of matched) {
      if (!phrase) continue;
      for (let start = text.indexOf(phrase); start !== -1; start = text.indexOf(phrase, start + 1)) {
        const end = start + phrase.length;
        if (/\w/.test(text[start - 1] ?? '') || /\w/.test(text[end] ?? '')) continue;
        remainder.fill(' ', start, end);
      }
    }
    let rest = remainder.join('');
    if (/\b(?:or|non|no|not|without|except|excluding|neither|nor)\b/.test(rest)) {
      throw new ValidationError('Unrecognized exclusion or alternative. Separate the filters or use search_cards for an explicit query.');
    }
    if (parsed.priceConstraints.length) {
      rest = rest.replace(/\b(?:price[ds]?|costs?|usd|dollars?|eur|euros?|tix|tickets?)\b|[$€]/g, ' ');
    }
    return [...new Set(rest.split(/[\s.]+/).filter(word => word &&
      !/^(?:find|show|me|get|please|a|an|the|some|any|either|of|that|are|is|have|has|with|and|but|in|for|my|cards?|decks?|format|legal|type|only|just|exactly|purely|solely|include|including|containing)$/.test(word)))];
  }
  
  // Mask symbol costs before punctuation removal or numeric value extraction.
  private extractSpecificCost(input: string) {
    if (/\b(?:mana cost|costs?)\s+(?:(?:of|is|exactly)\s+)?[\d{wubrgcsx}]+\//i.test(input)) {
      throw new ValidationError('Use search_cards for hybrid or complex mana costs.');
    }
    const costs: string[] = [];
    const text = input.replace(
      /\b(?:mana cost|costs?)\s+(?:(?:of|is|exactly)\s+)?((?:\{(?:\d+|[wubrgcsx])\}\s*)+|\d*[wubrgcsx]+\b|\d+\b)/gi,
      (match: string, cost: string, index: number) => {
        // Check for a second cost before masking the first one. A bare number
        // alone still belongs to the numeric mana-value parser.
        const rest = input.slice(index + match.length).trimStart();
        const alternative = /^(?:,\s*)?or\s+(?:(?:mana cost|costs?)\s+)?(?:\d|\{|[wubrgcsx]+\b)/i;
        // After a comma, distinguish another cost from a separate stat such as 3/3.
        const costList = /^,\s*(?:\d*[wubrgcsx]+\b|\{|\d+\s*(?:,|or\b))/i;
        if (alternative.test(rest) || costList.test(rest)) {
          throw new ValidationError('Specify one mana cost or use search_cards for an explicit OR.');
        }
        if (/^\d+$/.test(cost)) return match;
        costs.push(cost.replace(/[{}\s]/g, '').toUpperCase());
        return ' ';
      }
    );
    if (new Set(costs).size > 1 || /\b(?:mana cost|costs?)\s+(?:of\s+)?\{/i.test(text) || (costs.length && /[{}]/.test(text))) {
      throw new ValidationError('Specify one simple mana cost such as {2}{U}{U}, or use search_cards for complex symbols.');
    }
    return { text, manaSymbols: costs[0] };
  }

  /**
   * Preprocess text for better pattern matching
   */
  private preprocessText(text: string): string {
    if (/[+-]\d+\/[+-]\d+/.test(text)) {
      throw new ValidationError('Use search_cards for signed power/toughness changes or counters such as +1/+1.');
    }
    if (/!=|≠|[<>=]\s*[<>]|=\s*=|[<>]\s+=/.test(text)) {
      throw new ValidationError('Unsupported comparison. Use a single bound or an explicit search_cards query.');
    }
    return text
      .toLowerCase()
      .replace(/\b(?:don|doesn|isn|aren|can)['’]t\b/g, 'not')
      .replace(/\bnot (?:have|has)\b/g, 'without')
      .replace(/(\d)[–—](?=\d)/g, '$1-')
      .replace(/\b(\d+)\+(?=$|[\s,.])/g, '$1 or more')
      .replace(/>=|≥/g, ' at least ').replace(/<=|≤/g, ' at most ')
      .replace(/>/g, ' greater than ').replace(/</g, ' less than ').replace(/=/g, ' exactly ')
      // Join spaced price prefixes before removing commas. A trailing symbol
      // in "5€, 3/3" belongs to the price, even without the comma.
      .replace(/([$€])\s+(?=\d+\b(?!\/))/g, '$1')
      .replace(/[^\w\s$€./-]/g, ' ') // Preserve currency symbols and power/toughness shorthand.
      .replace(/\s+/g, ' ')        // Normalize whitespace
      .trim();
  }

  /**
   * Supplemental extraction currently supported directly in this parser.
   * Higher-signal domains such as color, type, price, archetype, and format
   * live in dedicated extractor modules instead.
   */
  private extractSupplementalConcepts(text: string, matched: Set<string>): SupplementalConcepts {
    return {
      ...this.extractOracleTerms(text, matched),
      manaCost: this.extractManaCost(text, matched),
      powerToughness: this.extractPowerToughness(text, matched),
    };
  }

  /**
   * Concept categories that are part of the ParsedQuery contract but do not yet
   * have dedicated extractors in this parser. Keeping them centralized makes the
   * current capability boundary explicit instead of implying hidden logic.
   */
  private createDeferredConcepts(): DeferredConcepts {
    return {
      legality: [],
      deckRoles: [],
      strategies: [],
      sets: [],
      rarity: [],
      timeConstraints: [],
      namePatterns: [],
      flavorText: [],
      artist: [],
    };
  }
  
  // Scan the fixed vocabulary together so "flying or cycling" spans both
  // categories. The start of each chain identifies an independent OR clause.
  private extractOracleTerms(text: string, recognized: Set<string>) {
    const keywords = ['flying', 'trample', 'haste', 'vigilance', 'lifelink', 'deathtouch', 'first strike', 'double strike',
      'hexproof', 'ward', 'reach', 'flash', 'shroud', 'menace', 'indestructible', 'defender'];
    const abilities = ['enters the battlefield', 'when dies', 'tap to add', 'sacrifice to'];
    const mechanics = ['storm', 'cascade', 'flashback', 'madness', 'cycling'];
    const vocabulary = [...keywords, ...abilities, ...mechanics].join('|');
    const matches = [...text.matchAll(new RegExp('\\b(?:' + vocabulary + ')\\b', 'g'))];
    const result: Pick<ParsedQuery, 'keywords' | 'abilities' | 'mechanics'> = {
      keywords: [], abilities: [], mechanics: []
    };
    let negation = false;
    let choiceGroup: number | undefined;
    for (const [index, match] of matches.entries()) {
      const [term] = match;
      if (choiceGroup === undefined) {
        const prefix = text.slice(0, match.index).match(/\b(?:no |not |without |non[- ]|excluding )$/)?.[0] ?? '';
        negation = !!prefix;
        recognized.add(prefix + term);
      }
      const next = matches[index + 1];
      const join = next && text.slice(match.index + term.length, next.index).trim();
      if (join && /^or (?:no|not|without|non|excluding)\b/.test(join)) {
        throw new ValidationError('Use “and” to separate exclusions from alternatives.');
      }
      if (join === 'or') {
        choiceGroup ??= match.index;
        recognized.add(term + ' or ' + next[0]);
      }
      const shared = { negation, choiceGroup, confidence: 0.85 };
      if (keywords.includes(term)) result.keywords.push({ ...shared, keyword: term });
      else if (abilities.includes(term)) result.abilities.push({ ...shared, ability: term, confidence: 0.80 });
      else result.mechanics.push({ ...shared, mechanic: term });
      if (join !== 'or') choiceGroup = undefined;
    }
    return result;
  }
  
  /**
   * Extract simple mana-value constraints from natural-language text.
   */
  private extractManaCost(text: string, matched: Set<string>): ManaCostConcept[] {
    const withoutMonetaryCosts = text.replace(
      /\bcosts?\b\s+(?:(?:at least|at most|no less than|no more than|greater than|less than|more than|under|over|above|below)\s+)?[$€]?\d+(?:\.\d+)?\s*(?:usd|dollars?|eur|euros?|tix|tickets?)\b/gi,
      ' '
    );

    return this.extractNumericConstraints(withoutMonetaryCosts, MANA_VALUE_SUBJECT, matched)
      .map(constraint => ({ ...constraint, confidence: 0.80 }));
  }
  
  /**
   * Extract simple power/toughness constraints from natural-language text.
   */
  private extractPowerToughness(text: string, matched: Set<string>): StatConcept[] {
    const constraints: StatConcept[] = [];
    for (const stat of ['power', 'toughness'] as const) {
      for (const constraint of this.extractNumericConstraints(text, stat, matched)) {
        constraints.push({ stat, ...constraint, confidence: 0.85 });
      }
    }

    const pair = text.match(/(\d+)\/(\d+)/);
    if (pair) {
      matched.add(pair[0]);
      constraints.push(
        { stat: 'power', exact: parseInt(pair[1], 10), confidence: 0.85 },
        { stat: 'toughness', exact: parseInt(pair[2], 10), confidence: 0.85 }
      );
    }

    return constraints;
  }

  private extractNumericConstraints(text: string, label: string, matched: Set<string>): Omit<ManaCostConcept, 'confidence'>[] {
    // Keep both ends of a range, including repeated subjects in either order.
    const subject = new RegExp('\\b' + label + '(?=\\s|\\d)', 'iu');
    if (subject.test(text) && /\d+\s+or\s+(?:\d+|power\b|toughness\b|cmc\b|mana value\b)/.test(text)) {
      throw new ValidationError('Ambiguous ' + (label.startsWith('(') ? 'mana value' : label) +
        ' alternatives. Specify a range or use search_cards for an explicit OR.');
    }
    const subjects = [...text.matchAll(new RegExp(subject, 'giu'))];
    return subjects.flatMap(({ index, 0: name }) => {
      const chunk = text.slice(index + name.length);
      // A follow-up like "and at most 3" belongs only to the last named quantity.
      const [range] = chunk.split(NUMERIC_SUBJECT, 1);
      const interval = range.match(/^\s*(?:(?:is|of) )?(?:between (\d+) (?:and|to) |(?:from )?(\d+)\s*(?:-|to)\s*)(\d+)(?![\w]|\.\d)/);
      if (interval) {
        if (/^\s*(?:[$€](?!\d)|(?:usd|dollars?|eur|euros?|tix|tickets?)\b)/.test(range.slice(interval[0].length))) return [];
        const min = Number(interval[1] ?? interval[2]);
        const max = Number(interval[3]);
        if (min > max) throw new ValidationError('The lower bound for ' + name + ' exceeds the upper bound.');
        matched.add(name + interval[0]);
        return [{ min, max }];
      }
      // "3 and under" is inclusive unless "under" starts a new amount.
      const pieces = range.split(/\s+and\s+(?=(?:at |no (?:less|more) than |less |greater |more |under\s*[$€]?\s*\d|over |above |below ))/);
      const constraints = pieces.map((part, i) => this.readComparison(part.trim(), value => {
        const unit = /^costs?$/.test(name) && /^ mana\b/.test(part.trimStart().slice(value.length)) ? ' mana' : '';
        const prefix = i ? '' : name + (part.startsWith(' ') ? ' ' : '');
        matched.add(prefix + value + unit);
      }));
      return constraints.filter((c): c is Omit<ManaCostConcept, 'confidence'> => c !== undefined);
    });
  }

  private readComparison(text: string, record: (value: string) => void): Omit<ManaCostConcept, 'confidence'> | undefined {
    const subject = '^(?:(?:is|of|exactly)\\s+)?';
    // In "power 3, $5 or less" the symbol prefixes the next amount.
    const number = '(\\d+)(?![\\p{L}\\p{N}]|\\.\\d|\\s*(?:[$€](?!\\d)|(?:usd|dollars?|eur|euros?|tix|tickets?)\\b))';
    const comparisons: Array<{
      pattern: RegExp;
      field: 'min' | 'max';
      comparison: '>' | '<' | '>=' | '<=';
    }> = [
      { pattern: new RegExp(`${subject}\\s*(?:at least|no less than)\\s*${number}`, 'iu'), field: 'min', comparison: '>=' },
      { pattern: new RegExp(`${subject}\\s*(?:greater than|more than|over|above)\\s*${number}`, 'iu'), field: 'min', comparison: '>' },
      { pattern: new RegExp(`${subject}\\s*(?:at most|no more than)\\s*${number}`, 'iu'), field: 'max', comparison: '<=' },
      { pattern: new RegExp(`${subject}\\s*(?:less than|under|below)\\s*${number}`, 'iu'), field: 'max', comparison: '<' },
      { pattern: new RegExp(`${subject}\\s*${number}\\s*(?:or greater|or more|and up)`, 'iu'), field: 'min', comparison: '>=' },
      { pattern: new RegExp(`${subject}\\s*${number}\\s*(?:or less|or fewer|and under)`, 'iu'), field: 'max', comparison: '<=' },
    ];

    for (const { pattern, field, comparison } of comparisons) {
      const match = text.match(pattern);
      if (match) {
        record(match[0]);
        return { [field]: parseInt(match[1], 10), comparison };
      }
    }

    const exact = text.match(new RegExp(`${subject}\\s*${number}`, 'iu'));
    if (exact) record(exact[0]);
    return exact ? { exact: parseInt(exact[1], 10), comparison: '=' } : undefined;
  }
  
  /**
   * Resolve conflicts between extracted concepts
   */
  private resolveConflicts(concepts: ExtractedConcepts): ParsedQuery {
    // Only color conflicts currently require normalization. Other concept
    // categories are returned as extracted until we add dedicated conflict
    // resolution rules for them.
    return {
      colors: this.resolveColorConflicts(concepts.colors),
      types: concepts.types,
      subtypes: concepts.subtypes,
      keywords: concepts.keywords,
      abilities: concepts.abilities,
      mechanics: concepts.mechanics,
      manaCost: concepts.manaCost,
      powerToughness: concepts.powerToughness,
      priceConstraints: concepts.priceConstraints,
      formats: concepts.formats,
      legality: concepts.legality,
      archetypes: concepts.archetypes,
      deckRoles: concepts.deckRoles,
      strategies: concepts.strategies,
      sets: concepts.sets,
      rarity: concepts.rarity,
      timeConstraints: concepts.timeConstraints,
      namePatterns: concepts.namePatterns,
      flavorText: concepts.flavorText,
      artist: concepts.artist,
      confidence: 0,
      ambiguities: [],
      context: {}
    };
  }
  
  /**
   * Resolve color conflicts (e.g., "red and blue" vs "only red")
   */
  private resolveColorConflicts(colors: ColorConcept[]): ColorConcept[] {
    if (colors.length <= 1) return colors;
    
    // If we have both exact and inclusive, prefer exact
    const hasExact = colors.some(c => c.exact);
    const hasInclusive = colors.some(c => c.inclusive);
    
    if (hasExact && hasInclusive) {
      return colors.filter(c => c.exact || c.anyOf || c.negation || c.multicolor || c.colorless);
    }
    
    return colors;
  }
  
  /**
   * Calculate overall confidence score
   */
  private calculateOverallConfidence(parsed: ParsedQuery): number {
    const conceptConfidences = [
      ...parsed.colors.map(c => c.confidence),
      ...parsed.types.map(t => t.confidence),
      ...parsed.archetypes.map(a => a.confidence),
      ...parsed.priceConstraints.map(p => p.confidence),
      ...parsed.formats.map(f => f.confidence),
      ...parsed.subtypes.map(s => s.confidence),
      ...parsed.keywords.map(k => k.confidence),
      ...parsed.abilities.map(a => a.confidence),
      ...parsed.mechanics.map(m => m.confidence),
      ...parsed.manaCost.map(m => m.confidence),
      ...parsed.powerToughness.map(s => s.confidence)
    ];
    
    if (conceptConfidences.length === 0) return 0;
    
    // Weighted average with bias toward higher confidence concepts
    return conceptConfidences.reduce((sum, conf) => {
      const weight = Math.pow(conf, 1.5); // Higher confidence gets more weight
      return sum + (conf * weight);
    }, 0) / conceptConfidences.length;
  }
  
  /**
   * Detect ambiguities in the parsed query
   */
  private detectAmbiguities(parsed: ParsedQuery): Ambiguity[] {
    const ambiguities: Ambiguity[] = [];
    
    // Check for color ambiguities
    if (parsed.colors.length > 1) {
      const colorNames = parsed.colors.map(c => c.colors.join('')).join(', ');
      ambiguities.push({
        type: 'color',
        description: `Multiple color interpretations found: ${colorNames}`,
        alternatives: parsed.colors.map(c => c.colors.join('')),
        confidence: 0.7
      });
    }
    
    return ambiguities;
  }
}
