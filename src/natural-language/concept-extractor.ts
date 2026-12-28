/**
 * @fileoverview Concept Extractor for Natural Language Query Building
 * 
 * This module maps parsed natural language concepts to Scryfall operators
 * and values, preserving the origin and authority of each constraint.
 */

import { choiceKey, clauseFamily, clauses, NUMERIC_OPERATORS } from './query-builder/query-assembly.js';
import { ValidationError } from '../types/mcp-types.js';
import { 
  ParsedQuery, 
  ConceptMapping, 
  ColorConcept, 
  ArchetypeConcept, 
  PriceConcept,
  TypeConcept,
  FormatConcept,
  KeywordConcept,
  ManaCostConcept,
  StatConcept
} from './types.js';

/**
 * Maps natural language concepts to Scryfall search operators
 */
export class ConceptExtractor {
  
  /**
   * Extract all concept mappings from a parsed query
   */
  extractMappings(parsed: ParsedQuery): ConceptMapping[] {
    return this.resolveConflicts(this.collectMappings(parsed).filter(m => !m.preference));
  }

  collectMappings(parsed: ParsedQuery): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    // Map each concept type to Scryfall operators
    mappings.push(...this.mapColors(parsed.colors));
    mappings.push(...this.mapTypes(parsed.types));
    mappings.push(...parsed.subtypes.map(subtype => ({
      operator: 't',
      value: subtype.subtype,
      conjunction: true,
      confidence: subtype.confidence,
    })));
    if (parsed.manaSymbols) {
      mappings.push({ operator: 'mana', value: parsed.manaSymbols, comparison: '=', confidence: 1 });
    }
    mappings.push(...this.mapArchetypes(parsed.archetypes).map(m => ({
      ...m, source: 'inferred' as const, preference: true
    })));
    mappings.push(...this.mapPrices(parsed.priceConstraints));
    mappings.push(...this.mapFormats(parsed.formats));
    mappings.push(...this.mapKeywords(parsed.keywords));
    mappings.push(...parsed.abilities.map(ability => ({
      operator: 'o',
      value: ability.ability,
      negation: ability.negation,
      conjunction: ability.choiceGroup === undefined,
      choiceGroup: ability.choiceGroup,
      confidence: ability.confidence,
    })));
    mappings.push(...parsed.mechanics.map(mechanic => ({
      operator: 'kw',
      value: mechanic.mechanic,
      negation: mechanic.negation,
      conjunction: mechanic.choiceGroup === undefined,
      choiceGroup: mechanic.choiceGroup,
      confidence: mechanic.confidence,
    })));
    mappings.push(...this.mapManaCost(parsed.manaCost));
    mappings.push(...this.mapPowerToughness(parsed.powerToughness));
    
    if (parsed.preferred) {
      mappings.push(...this.collectMappings(parsed.preferred).map(m => ({ ...m, preference: true })));
    }
    return mappings.map(m => ({ source: 'text', ...m }));
  }
  
  /**
   * Map color concepts to Scryfall color operators
   */
  mapColors(colors: ColorConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const colorConcept of colors) {
      if (colorConcept.anyOf) {
        mappings.push({ operator: 'c', value: colorConcept.colors.join(''),
          alternatives: colorConcept.colors, negation: colorConcept.negation,
          comparison: colorConcept.exact ? '=' : undefined,
          confidence: colorConcept.confidence });
      } else if (colorConcept.colorless) {
        mappings.push({
          operator: 'c',
          value: 'c',
          negation: colorConcept.negation,
          confidence: colorConcept.confidence,
        });
      } else if (colorConcept.multicolor) {
        mappings.push({
          operator: 'c',
          value: 'm',
          negation: colorConcept.negation,
          confidence: colorConcept.confidence,
        });
      } else if (colorConcept.colors.length > 0) {
        const value = colorConcept.colors.join('');
        const operator = 'c';
        const comparison = colorConcept.exact || colorConcept.exclusive ? '=' :
                          colorConcept.inclusive ? '>=' : undefined;
        
        mappings.push({
          operator,
          value,
          comparison,
          negation: colorConcept.negation,
          confidence: colorConcept.confidence,
        });
      }
    }
    
    return mappings;
  }
  
  /**
   * Map type concepts to Scryfall type operators
   */
  mapTypes(types: TypeConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const typeConcept of types) {
      if (typeConcept.type) {
        const alternatives = typeConcept.type.split(' OR ');
        for (const type of alternatives) {
          const negatedType = type.startsWith('-t:');
          mappings.push({
            operator: 't',
            value: negatedType ? type.slice(3) : type,
            negation: negatedType,
            conjunction: !typeConcept.anyOf && alternatives.length === 1,
            confidence: typeConcept.confidence,
          });
        }
      }
      
      if (typeConcept.supertype) {
        mappings.push({
          operator: 't',
          value: typeConcept.supertype,
          conjunction: true,
          confidence: typeConcept.confidence,
        });
      }

      if (typeConcept.function) {
        mappings.push({
          operator: 'function',
          value: typeConcept.function,
          confidence: typeConcept.confidence,
        });
      }
    }
    
    return mappings;
  }
  
  /**
   * Map archetype concepts to multiple Scryfall constraints
   */
  mapArchetypes(archetypes: ArchetypeConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const archetype of archetypes) {
      const constraints = archetype.constraints;
      
      // Map CMC constraints
      if (constraints.cmcRange) {
        const [min, max] = constraints.cmcRange;
        mappings.push({
          operator: 'cmc',
          value: min.toString(),
          comparison: '>=',
          confidence: archetype.confidence * 0.8,
        });
        mappings.push({
          operator: 'cmc',
          value: max.toString(),
          comparison: '<=',
          confidence: archetype.confidence * 0.8,
        });
      }
      
      // Map power constraints
      if (constraints.powerMin) {
        mappings.push({
          operator: 'pow',
          value: constraints.powerMin.toString(),
          comparison: '>=',
          confidence: archetype.confidence * 0.7,
        });
      }
      
      // Map keyword constraints
      if (constraints.keywords) {
        for (const keyword of constraints.keywords) {
          mappings.push({
            operator: 'o',
            value: keyword,
            confidence: archetype.confidence * 0.6,
          });
        }
      }
      
      // Map function constraints
      if (constraints.functions) {
        for (const func of constraints.functions) {
          mappings.push({
            operator: 'function',
            value: func,
            confidence: archetype.confidence * 0.8,
          });
        }
      }
      
      // Map card type constraints
      if (constraints.cardTypes) {
        for (const type of constraints.cardTypes) {
          mappings.push({
            operator: 't',
            value: type,
            confidence: archetype.confidence * 0.9,
          });
        }
      }
    }
    
    return mappings;
  }
  
  /**
   * Map price concepts to Scryfall price operators
   */
  mapPrices(prices: PriceConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const price of prices) {
      const currencyOperator = price.currency === 'eur' ? 'eur' : 
                              price.currency === 'tix' ? 'tix' : 'usd';
      
      if (price.max !== undefined) {
        mappings.push({
          operator: currencyOperator,
          value: price.max.toString(),
          comparison: price.strictMax ? '<' : '<=',
          source: price.estimated ? 'inferred' : 'text',
          confidence: price.confidence,
        });
      }
      
      if (price.min !== undefined) {
        mappings.push({
          operator: currencyOperator,
          value: price.min.toString(),
          comparison: price.strictMin ? '>' : '>=',
          source: price.estimated ? 'inferred' : 'text',
          confidence: price.confidence,
        });
      }
    }
    
    return mappings;
  }
  
  /**
   * Map format concepts to Scryfall format operators
   */
  mapFormats(formats: FormatConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const format of formats) {
      mappings.push({
        operator: 'f',
        value: format.name,
        negation: format.negation,
        conjunction: !format.anyOf,
        confidence: format.confidence,
      });
    }
    
    return mappings;
  }
  
  /**
   * Match the keyword itself. Oracle text can merely reference a keyword.
   */
  mapKeywords(keywords: KeywordConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const keyword of keywords) {
      mappings.push({
        operator: 'kw',
        value: keyword.keyword,
        negation: keyword.negation,
        conjunction: keyword.choiceGroup === undefined,
        choiceGroup: keyword.choiceGroup,
        confidence: keyword.confidence,
      });
    }
    
    return mappings;
  }
  
  /**
   * Map mana cost concepts to CMC operators
   */
  mapManaCost(manaCosts: ManaCostConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const manaCost of manaCosts) {
      if (manaCost.exact !== undefined) {
        mappings.push({
          operator: 'cmc',
          value: manaCost.exact.toString(),
          comparison: '=',
          confidence: manaCost.confidence,
        });
      }
      
      if (manaCost.min !== undefined) {
        mappings.push({
          operator: 'cmc',
          value: manaCost.min.toString(),
          comparison: manaCost.comparison === '>' ? '>' : '>=',
          confidence: manaCost.confidence,
        });
      }
      
      if (manaCost.max !== undefined) {
        mappings.push({
          operator: 'cmc',
          value: manaCost.max.toString(),
          comparison: manaCost.comparison === '<' ? '<' : '<=',
          confidence: manaCost.confidence,
        });
      }
    }
    
    return mappings;
  }
  
  /**
   * Map power/toughness concepts to stat operators
   */
  mapPowerToughness(stats: StatConcept[]): ConceptMapping[] {
    const mappings: ConceptMapping[] = [];
    
    for (const stat of stats) {
      const operator = stat.stat === 'power' ? 'pow' : 'tou';
      
      if (stat.exact !== undefined) {
        mappings.push({
          operator,
          value: stat.exact.toString(),
          comparison: '=',
          confidence: stat.confidence,
        });
      }
      
      if (stat.min !== undefined) {
        mappings.push({
          operator,
          value: stat.min.toString(),
          comparison: stat.comparison === '>' ? '>' : '>=',
          confidence: stat.confidence,
        });
      }
      
      if (stat.max !== undefined) {
        mappings.push({
          operator,
          value: stat.max.toString(),
          comparison: stat.comparison === '<' ? '<' : '<=',
          confidence: stat.confidence,
        });
      }
    }
    
    return mappings;
  }
  
  /**
   * Resolve conflicts between mappings
   */
  resolveConflicts(mappings: ConceptMapping[]): ConceptMapping[] {
    const grouped = new Map<string, ConceptMapping[]>();
    for (const mapping of mappings) {
      const family = clauseFamily(mapping.operator);
      const group = grouped.get(family) ?? [];
      group.push(mapping);
      grouped.set(family, group);
    }
    const cost = grouped.get('mana')?.[0].value;
    if (cost && grouped.has('cmc') && !cost.includes('X')) {
      const manaValue = Number(cost.match(/^\d+/)?.[0] ?? 0) + cost.replace(/^\d+/, '').length;
      // Check consistency without adding an implied mana-value filter.
      resolveBounds('cmc', [...grouped.get('cmc')!, {
        operator: 'cmc', value: String(manaValue), comparison: '=', confidence: 1
      }]);
    }
    return [...grouped].flatMap(([operator, group]) => {
      if (NUMERIC_OPERATORS.has(operator)) {
        return resolveBounds(operator, group);
      }
      if (operator === 'c') {
        const excluded = group.filter(m => m.negation && !m.alternatives);
        const positives = group.filter(m => !m.negation && !m.alternatives);
        const conflicts = positives.some(m => excluded.some(n =>
          n.comparison === '=' ? m.comparison === '=' && n.value === m.value
            : [...n.value].every(c => m.value.includes(c))
        ));
        if (conflicts ||
            (positives.some(m => m.value === 'c') && positives.some(m => m.value !== 'c'))) {
          throw new ValidationError('Conflicting color requirements. Check required and excluded colors.');
        }
      }
      const unique = new Map<string, ConceptMapping>();
      for (const m of group) {
        const choice = !m.negation && !m.conjunction ? choiceKey(m) : undefined;
        const key = JSON.stringify([m.operator, m.value, !!m.negation, m.comparison, !!m.conjunction, m.alternatives, choice]);
        if (!unique.has(key)) unique.set(key, m);
      }
      const values = [...unique.values()];
      if (!['f', 't', 'o'].includes(operator)) return values;
      const excluded = values.filter(m => m.negation);
      const required = values.filter(m => !m.negation && m.conjunction);
      const choices = clauses(values.filter(m => !m.negation && !m.conjunction));
      const sameTerm = (m: ConceptMapping, n: ConceptMapping) => n.operator === m.operator && n.value === m.value;
      const forbidden = (m: ConceptMapping) => excluded.some(n => sameTerm(m, n));
      if (required.some(forbidden) || choices.some(group => group.every(forbidden))) {
        if (operator === 'o') {
          throw new ValidationError('Conflicting requirements. Remove an exclusion or change the required terms.');
        }
        const name = operator === 't' ? 'type' : 'format';
        throw new ValidationError('Conflicting ' + name + ' requirements. Check required and excluded ' + name + 's.');
      }
      const remaining = choices.flatMap(group => group.some(c => required.some(m => sameTerm(c, m)))
        ? [] : group.filter(m => !forbidden(m)));
      return [...remaining, ...required, ...excluded];
    });
  }
}

function resolveBounds(operator: string, group: ConceptMapping[]): ConceptMapping[] {
  // A numeric user constraint supersedes a qualitative budget estimate.
  const explicit = group.filter(m => m.source !== 'inferred');
  const bounds = explicit.length ? explicit : group;
  let lower: ConceptMapping | undefined;
  let upper: ConceptMapping | undefined;
  for (const m of bounds) {
    const value = Number(m.value);
    if (!Number.isFinite(value)) throw new ValidationError('Use a finite number for ' + operator);
    if (m.comparison !== '<' && m.comparison !== '<=' &&
        (!lower || value > Number(lower.value) || (value === Number(lower.value) && m.comparison === '>'))) lower = m;
    if (m.comparison !== '>' && m.comparison !== '>=' &&
        (!upper || value < Number(upper.value) || (value === Number(upper.value) && m.comparison === '<'))) upper = m;
  }
  if (lower && upper) {
    const min = Number(lower.value);
    const max = Number(upper.value);
    if (min > max || (min === max && (lower.comparison === '>' || upper.comparison === '<'))) {
      const field = new Map([['cmc', 'mana value'], ['pow', 'power'], ['tou', 'toughness']]).get(operator) ?? operator;
      throw new ValidationError('Conflicting ' + field + ' bounds. Specify overlapping values.');
    }
    if (min === max) return [{ ...lower, comparison: '=' }];
  }
  return [lower, upper].filter((m): m is ConceptMapping => m !== undefined);
}
