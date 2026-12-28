import { expectLog } from "./helpers/expected-logs.js";
import { describe, expect, it, vi } from 'vitest';
import { NaturalLanguageParser } from '../src/natural-language/parser.js';
import { ConceptExtractor } from '../src/natural-language/concept-extractor.js';
import { QueryBuilderEngine } from '../src/natural-language/query-builder.js';
import { buildBaseQuery } from '../src/natural-language/query-builder/query-assembly.js';
import { generateAlternatives } from '../src/natural-language/query-builder/query-optimization.js';
import { generateExplanation } from '../src/natural-language/query-builder/query-explanations.js';
import { ConceptMapping, BuildOptions } from '../src/natural-language/types.js';

function build(client: unknown, text: string, options: BuildOptions) {
  return new QueryBuilderEngine(new ConceptExtractor(), client as never)
    .build(new NaturalLanguageParser().parse(text), { test_query: true, ...options });
}

describe('Natural-Language Query Builder', () => {
  describe('query assembly helpers', () => {
    it('groups repeated operators into usable Scryfall clauses', () => {
      const mappings: ConceptMapping[] = [
        { operator: 'c', value: 'u', confidence: 0.9, comparison: '=' },
        { operator: 't', value: 'instant', confidence: 0.9 },
        { operator: 't', value: 'sorcery', confidence: 0.8 },
        { operator: 'usd', value: '5', confidence: 0.95, comparison: '<=' },
        { operator: 'pow', value: '2', confidence: 0.8, comparison: '>=' },
      ];

      const query = buildBaseQuery(mappings);

      expect(query).toContain('c=u');
      expect(query).toContain('(t:instant OR t:sorcery)');
      expect(query).toContain('usd<=5');
      expect(query).toContain('pow>=2');
    });

    it('adds format restrictions without disturbing the existing query', async () => {
      const result = await build({}, 'artifacts at most $5', { optimize_for: 'precision', format: 'commander', test_query: false });
      expect(result.query).toBe('t:artifact usd<=5 f:commander');
      expect((await build({}, '', { optimize_for: 'precision', format: 'modern', test_query: false })).query).toBe('f:modern');
    });
  });

  describe('query optimization helpers', () => {
    it.each([
      ['precision', 'creatures with power at least 3', '(f:standard OR f:modern OR f:commander)'],
      ['recall', 'instants with power at least 3', '(t:instant OR t:sorcery)'],
      ['budget', 'artifacts', 'usd<=5'],
      ['discovery', 'legendary', '(is:unique OR is:reserved OR is:promo)'],
    ] as const)('offers %s as an alternative only', async (optimize_for, text, clause) => {
      const result = await build({}, text, { optimize_for, test_query: false });
      expect(result.query).not.toContain(clause);
      expect(result.query).not.toContain('usd<=50');
      expect(result.alternatives[0].query).toContain(clause);
    });

    it('broadens queries that return no results and narrows queries that are too broad', async () => {
      const mockClient = {
        searchCards: vi
          .fn()
          .mockResolvedValueOnce({ total_cards: 0, data: [] })
          .mockResolvedValueOnce({ total_cards: 12, data: [] })
          .mockResolvedValueOnce({ total_cards: 500, data: [] })
          .mockResolvedValueOnce({ total_cards: 18, data: [] }),
      };

      const broadened = await build(
        mockClient as never,
        'artifacts with cmc 4 at most $5',
        { optimize_for: 'precision', max_results: 20 }
      );
      const narrowed = await build(
        mockClient as never,
        'artifacts',
        { optimize_for: 'precision', max_results: 20 }
      );

      expect(broadened.query).toBe('t:artifact usd<=5 cmc=4');
      expect(broadened.testSummary?.total_cards).toBe(0);
      expect(broadened.alternatives[0].query).toContain('cmc<=4');
      expect(broadened.alternatives[0].query).toContain('usd<=10');
      expect(broadened.alternatives[0].type).toBe('broadening');
      expect(broadened.alternatives[0].testSummary).toEqual({ total_cards: 12, has_more: false });

      expect(narrowed.query).toBe('t:artifact');
      expect(narrowed.testSummary?.total_cards).toBe(500);
      expect(narrowed.alternatives[0].query).toContain('f:modern');
      expect(narrowed.alternatives[0].query).toContain('usd<=20');
      expect(narrowed.alternatives[0].type).toBe('narrowing');
      expect(narrowed.alternatives[0].testSummary).toEqual({ total_cards: 18, has_more: false });
      expect(mockClient.searchCards).toHaveBeenCalledTimes(4);
    });

    it('keeps an adjustment when only the adjusted-query recount fails', async () => {
      expectLog("warn", "Adjusted query testing failed", { operation: "adjusted_query_test" });
      const mockClient = {
        searchCards: vi
          .fn()
          .mockResolvedValueOnce({ total_cards: 0, data: [] })
          .mockRejectedValueOnce(new Error('temporary recount failure')),
      };

      const result = await build(
        mockClient as never,
        'creatures at most $5',
        { optimize_for: 'precision', max_results: 20 }
      );

      expect(result.query).toBe('t:creature usd<=5');
      expect(result.testSummary?.total_cards).toBe(0);
      expect(result.alternatives[0].query).toContain('usd<=10');
      expect(result.alternatives[0].type).toBe('broadening');
      expect(result.alternatives[0].testSummary).toBeUndefined();
      expect(result.alternatives[0].verificationFailed).toBe(true);
    });

    it('does not report narrowing when existing constraints leave the query unchanged', async () => {
      const mockClient = {
        searchCards: vi.fn().mockResolvedValue({ total_cards: 350, data: [] }),
      };

      const result = await build(
        mockClient as never,
        'artifacts in commander at most $10',
        { optimize_for: 'precision', max_results: 20 }
      );

      expect(result.query).toBe('t:artifact usd<=10 f:commander');
      expect(result.alternatives.every(alt => alt.type === 'optimization' && !alt.testSummary)).toBe(true);
      expect(mockClient.searchCards).toHaveBeenCalledTimes(1);
    });
  });

  describe('query explanation helpers', () => {
    it('describes mapped constraints and generates alternative strategies when format is fixed', () => {
      const mappings: ConceptMapping[] = [
        { operator: 'c', value: 'u', confidence: 0.95 },
        { operator: 't', value: 'instant', confidence: 0.9 },
        { operator: 'usd', value: '5', comparison: '<=', confidence: 0.85 },
        { operator: 'o', value: 'counter target spell', confidence: 0.8 },
      ];

      mappings.push({ operator: 'f', value: 'modern', confidence: 1, conjunction: true });
      const explanation = generateExplanation(mappings);
      const alternatives = generateAlternatives(mappings, { optimize_for: 'precision', format: 'modern' }, undefined);

      expect(explanation).toContain('Cards that are blue');
      expect(explanation).toContain('instant cards');
      expect(explanation).toContain('with counter target spell effects');
      expect(explanation).toContain('priced <=$5');
      expect(explanation).toContain('legal in modern format');

      expect(alternatives).toHaveLength(2);
      expect(alternatives.every((alternative) => alternative.type === 'optimization')).toBe(true);
      expect(alternatives.every(alt => alt.query.includes('usd<=5') && alt.query !== buildBaseQuery(mappings))).toBe(true);
      expect(alternatives.every((alternative) => alternative.query.includes('f:modern'))).toBe(true);
    });
  });

  describe('realistic prompt evaluation', () => {
    it('broadens a budget counterspell query while preserving the main intent', async () => {
      const parser = new NaturalLanguageParser();
      const mockClient = {
        searchCards: vi.fn(async ({ query }: { query: string }) => ({
          total_cards: query.includes('usd<10') ? 12 : 0,
          data: [],
        })),
      };
      const builder = new QueryBuilderEngine(new ConceptExtractor(), mockClient as never);

      const parsed = parser.parse('blue counterspells under $5 for modern', {
        targetFormat: 'modern',
        optimizationStrategy: 'precision',
        maxResults: 20,
      });
      const result = await builder.build(parsed, {
        optimize_for: 'precision',
        format: 'modern',
        max_results: 20,
        test_query: true,
      });

      expect(result.query).toContain('f:modern');
      expect(result.query).toContain('usd<5');
      expect(result.alternatives[0].query).toContain('usd<10');
      expect(result.query).toContain('c:u');
      expect(result.query).toContain('(t:instant OR t:sorcery)');
      expect(result.alternatives[0].type).toBe('broadening');
      expect(result.testSummary?.total_cards).toBe(0);
      expect(result.alternatives[0].testSummary).toEqual({ total_cards: 12, has_more: false });
      expect(result.explanation).toContain('priced <$5');
    });

    it('does not claim to narrow an overly broad already-constrained artifact search', async () => {
      const parser = new NaturalLanguageParser();
      const mockClient = {
        searchCards: vi.fn(async () => ({
          total_cards: 350,
          data: [],
        })),
      };
      const builder = new QueryBuilderEngine(new ConceptExtractor(), mockClient as never);

      const parsed = parser.parse('budget artifact cards for commander', {
        targetFormat: 'commander',
        optimizationStrategy: 'precision',
        maxResults: 20,
      });
      const result = await builder.build(parsed, {
        optimize_for: 'precision',
        format: 'commander',
        max_results: 20,
        test_query: true,
      });

      expect(result.query).toContain('t:artifact');
      expect(result.query).toContain('f:commander');
      expect(result.query).toContain('usd<=10');
      expect(result.alternatives.every(alt => alt.type === 'optimization' && !alt.testSummary)).toBe(true);
      expect(result.testSummary).toEqual({ total_cards: 350, has_more: false });
      expect(result.explanation).toContain('artifact cards');
    });

    it('skips live query testing when test_query is disabled', async () => {
      const parser = new NaturalLanguageParser();
      const mockClient = {
        searchCards: vi.fn(),
      };
      const builder = new QueryBuilderEngine(new ConceptExtractor(), mockClient as never);

      const parsed = parser.parse('blue counterspells under $5 for modern', {
        targetFormat: 'modern',
        optimizationStrategy: 'precision',
        maxResults: 20,
      });
      const result = await builder.build(parsed, {
        optimize_for: 'precision',
        format: 'modern',
        max_results: 20,
        test_query: false,
      });

      expect(mockClient.searchCards).not.toHaveBeenCalled();
      expect(result.alternatives.every(alt => alt.type === 'optimization' && !alt.testSummary)).toBe(true);
      expect(result.testSummary).toBeUndefined();
      expect(result.query).toContain('f:modern');
    });

    it('keeps inferred formats on alternatives without creating conflicting format clauses', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const result = await builder.build(
        parser.parse('blue creatures for modern'),
        { optimize_for: 'precision', max_results: 20, test_query: false }
      );

      expect(result.alternatives).toHaveLength(3);
      expect(result.alternatives.every((alternative) => alternative.query.includes('f:modern'))).toBe(true);
      expect(result.alternatives.every((alternative) => !alternative.query.includes('f:standard'))).toBe(true);
      expect(result.alternatives.every((alternative) => !alternative.query.includes('f:commander'))).toBe(true);
    });

    it('renders natural numeric comparators as Scryfall comparisons', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const result = await builder.build(
        parser.parse('creatures with power 3 or greater, toughness less than 4, and mana cost at most 5'),
        { optimize_for: 'budget', max_results: 20, test_query: false }
      );

      expect(result.query).toContain('pow>=3');
      expect(result.query).toContain('tou<4');
      expect(result.query).toContain('cmc<=5');
      expect(result.query).not.toContain('pow=3');
      expect(result.query).not.toContain('tou<=4');
      expect(result.query).not.toContain('cmc=5');
    });

    it('preserves strict natural numeric boundaries in the generated query', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const result = await builder.build(
        parser.parse('creatures with power greater than 3 and toughness less than 4'),
        { optimize_for: 'budget', max_results: 20, test_query: false }
      );

      expect(result.query).toContain('pow>3');
      expect(result.query).toContain('tou<4');
      expect(result.query).not.toContain('pow>=3');
      expect(result.query).not.toContain('tou<=4');
    });

    it('preserves functional, subtype, and mechanic intent in generated queries', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const counterspellResult = await builder.build(
        parser.parse('blue counterspells under $5 for modern'),
        { optimize_for: 'precision', format: 'modern', max_results: 20, test_query: false }
      );
      const dragonResult = await builder.build(
        parser.parse('modern dragon creatures with cycling'),
        { optimize_for: 'precision', format: 'modern', max_results: 20, test_query: false }
      );

      expect(counterspellResult.query).toContain('function:counterspell');
      expect(counterspellResult.query).toContain('(t:instant OR t:sorcery)');
      expect(counterspellResult.query).not.toContain('t:instant OR sorcery');
      expect(dragonResult.query).toContain('t:dragon');
      expect(dragonResult.query).toContain('t:creature t:dragon');
      expect(dragonResult.query).toContain('kw:cycling');
    });

    it('keeps independent type and oracle constraints conjunctive', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const result = await builder.build(
        parser.parse('artifact creatures with flying and cycling'),
        { optimize_for: 'precision', max_results: 20, test_query: false }
      );

      expect(result.query).toContain('t:artifact');
      expect(result.query).toContain('t:creature');
      expect(result.query).not.toContain('(t:creature OR t:artifact)');
      expect(result.query).not.toContain('(t:artifact OR t:creature)');
      expect(result.query).toContain('kw:"flying"');
      expect(result.query).toContain('kw:"cycling"');
      expect(result.query).not.toContain('(kw:"cycling" OR kw:"flying")');
      expect(result.query).not.toContain('(kw:"flying" OR kw:"cycling")');
    });

    it('preserves explicit price budgets in every generated alternative', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const result = await builder.build(
        parser.parse('blue creatures'),
        {
          optimize_for: 'precision',
          max_results: 20,
          price_budget: { max: 7, currency: 'usd' },
          test_query: false,
        }
      );

      expect(result.query).toContain('usd<=7');
      expect(result.alternatives.length).toBeGreaterThan(0);
      expect(result.alternatives.every(alternative => alternative.query.includes('usd<=7'))).toBe(true);
    });

    it('does not infer subtypes or mechanics from substrings inside unrelated words', async () => {
      const parser = new NaturalLanguageParser();
      const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);

      const selfMillResult = await builder.build(
        parser.parse('self mill cards'),
        { optimize_for: 'precision', format: 'modern', max_results: 20, test_query: false }
      );
      const brainstormResult = await builder.build(
        parser.parse('cards named Brainstorm'),
        { optimize_for: 'precision', format: 'modern', max_results: 20, test_query: false }
      );

      expect(selfMillResult.query).not.toContain('t:elf');
      expect(brainstormResult.query).not.toContain('kw:storm');
    });
  });
});
