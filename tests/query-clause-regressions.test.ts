import { describe, expect, it, vi } from 'vitest';
import { ConceptExtractor } from '../src/natural-language/concept-extractor.js';
import { NaturalLanguageParser } from '../src/natural-language/parser.js';
import { QueryBuilderEngine } from '../src/natural-language/query-builder.js';
import { BuildScryfallQueryTool } from '../src/tools/build-scryfall-query.js';
import { validateScryfallQuery } from '../src/utils/query-validator.js';

function build(input: string, format?: string) {
  const builder = new QueryBuilderEngine(new ConceptExtractor(), { searchCards: vi.fn() } as never);
  return builder.build(new NaturalLanguageParser().parse(input), { optimize_for: 'precision', format });
}

describe('independent query clauses', () => {
  it.each([
    ['power at least 3, $5 or less', 'usd<=5 pow>=3'],
    ['power at least 3, $ 5 or less', 'usd<=5 pow>=3'],
    ['toughness 4, €5.50 or less', 'eur<=5.5 tou=4'],
    ['mana value at most 2, $10 or more', 'usd>=10 cmc<=2'],
    ['power at least 3 and priced at most 5€', 'eur<=5 pow>=3'],
  ])('keeps stats separate from prices in %s', async (input, expected) => {
    expect((await build('creatures with ' + input)).query).toBe('t:creature ' + expected);
  });

  it.each([
    ['under 5€, 3/3', 'eur<5 pow=3 tou=3'],
    ['costs under 5$, 10/10', 'usd<5 pow=10 tou=10'],
  ])('keeps a suffix price before stat shorthand in %s', async (input, expected) => {
    expect((await build('creatures ' + input)).query).toBe('t:creature ' + expected);
  });

  it.each([
    ['power 3 and under in Modern', 'f:modern pow<=3'],
    ['toughness 4 and under with flying', 'kw:flying tou<=4'],
    ['mana value 2 and under and power 4', 'cmc<=2 pow=4'],
    ['power 3 and under $5', 'usd<5 pow=3'],
    ['power at least 2 and under 5', 'pow>=2 pow<5'],
  ])('distinguishes inclusive suffixes from new comparisons in %s', async (input, expected) => {
    expect((await build('creatures with ' + input)).query).toBe('t:creature ' + expected);
  });

  it.each([
    ['power 4 and toughness at least 1 and at most 3', 'pow=4 tou>=1 tou<=3'],
    ['toughness 1 and power at least 2 and less than 5', 'pow>=2 pow<5 tou=1'],
    ['mana value 5 and power at least 1 and under 3', 'cmc=5 pow>=1 pow<3'],
    ['power 4 and cmc at least 1 and at most 3', 'cmc>=1 cmc<=3 pow=4'],
    ['power at least 2 and under 5 and toughness 7', 'pow>=2 pow<5 tou=7'],
    ['power 4 priced at least $1 and at most 3', 'usd>=1 usd<=3 pow=4'],
    ['power 4 and toughness at least 1 and no more than 3', 'pow=4 tou>=1 tou<=3'],
  ])('binds each follow-up comparison to the nearest numeric subject in %s', async (input, expected) => {
    expect((await build('creatures with ' + input)).query).toBe('t:creature ' + expected);
  });

  it.each([
    ['without instants or sorceries', '-t:instant -t:sorcery'],
    ['excluding artifacts or creatures or lands', '-t:artifact -t:creature -t:land'],
    ['not enchantments or planeswalkers', '-t:enchantment -t:planeswalker'],
  ])('keeps every excluded type out of the query and suggestions for %s', async (input, expected) => {
    const result = await build('cards ' + input);
    expect(result.query).toBe(expected);
    for (const alt of result.alternatives) expect(alt.query).toContain(expected);
    for (const term of expected.split(' ')) expect(result.explanation).toContain('not ' + term.slice(3));
  });

  it('ends a type exclusion before a separately required type', async () => {
    const result = await build('cards without instants or sorceries and with artifact type');
    expect(result.query).toBe('t:artifact -t:instant -t:sorcery');
  });

  it.each([
    '2U or 3U', '{2}{U} or 3U', '2U or {3}{U}', '2 or 3U', '2U or 3', '2 or U', 'W or U',
    '2U, 3U or 4U', '2U, 3U, or 4U',
  ])(
    'rejects unsupported mana cost alternatives %s before verification', async costs => {
      const searchCards = vi.fn().mockResolvedValue({ data: [], total_cards: 0 });
      const result = await new BuildScryfallQueryTool({ searchCards } as never).execute({
        natural_query: 'creatures with mana cost ' + costs, test_query: true,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/mana (cost|value)/i);
      expect(searchCards).not.toHaveBeenCalled();
    }
  );

  it('keeps a single mana cost alongside independent type and format alternatives', async () => {
    const result = await build('creatures or instants with mana cost 2U in modern or legacy');
    expect(result.query).toContain('mana=2U');
    expect(result.query).toContain('(t:creature OR t:instant)');
    expect(result.query).toContain('(f:modern OR f:legacy)');
  });

  it('keeps comma-separated power/toughness shorthand independent of a mana cost', async () => {
    const result = await build('creatures with mana cost 2U, 3/3');
    expect(result.query).toContain('mana=2U');
    expect(result.query).toContain('pow=3 tou=3');
  });

  it('intersects preferred format choices with the required choices', async () => {
    const result = await build('creatures legal in Modern or Legacy, preferably Standard or Pioneer');
    expect(result.query).toBe('t:creature (f:modern OR f:legacy)');
    expect(result.alternatives[0].query).toBe(result.query + ' (f:standard OR f:pioneer)');
  });

  it('only simplifies the group satisfied by a structured restriction', async () => {
    const result = await build('creatures legal in Modern or Legacy, preferably Standard or Legacy', 'modern');
    expect(result.query).toBe('t:creature f:modern');
    expect(result.alternatives[0].query).toContain('(f:standard OR f:legacy)');
    expect(result.alternatives[0].query).toContain('f:modern');
  });

  it('retains overlapping choices independently', async () => {
    const result = await build('creatures or instants, preferably creatures or artifacts');
    expect(result.query).toBe('(t:creature OR t:instant)');
    expect(result.alternatives[0].query).toBe(result.query + ' (t:creature OR t:artifact)');
  });

  it('keeps individual keyword choices together in queries, explanations and suggestions', async () => {
    const result = await build('creatures with flying or trample and double strike or cycling');
    const terms = '(kw:"flying" OR kw:"trample") (kw:"double strike" OR kw:"cycling")';
    expect(result.query).toBe('t:creature ' + terms);
    expect(result.explanation).toContain('with flying or trample and with double strike or cycling');
    for (const alternative of result.alternatives) expect(alternative.query).toContain(terms);
  });

  it('distinguishes having a keyword from mentioning text without losing the OR', async () => {
    const result = await build('creatures with flying or enters the battlefield');
    expect(result.query).toBe('t:creature (kw:"flying" OR o:"enters the battlefield")');
    expect(validateScryfallQuery(result.query).warnings).toEqual([]);
    expect(validateScryfallQuery('keyword:flying -kw:reach').warnings).toEqual([]);
  });

  it('negates both choices under without and preserves viable choices under exclusions', async () => {
    expect((await build('creatures without flying or trample')).query).toBe('t:creature -kw:"flying" -kw:"trample"');
    expect((await build('creatures with flying or trample but not flying')).query)
      .toBe('t:creature kw:"trample" -kw:"flying"');
  });
});

describe('price phrase ownership', () => {
  it.each([
    ['budget creatures between $5 and $20', 'usd>=5 usd<=20'],
    ['cheap creatures over $5', 'usd>5'],
    ['inexpensive creatures €5.50 or more', 'eur>=5.5'],
    ['affordable creatures from 4 to 9 tix', 'tix>=4 tix<=9'],
    ['budget of $12 and over $5', 'usd>5 usd<=12'],
    ['budget creatures $8', 'usd<=8'],
    ['cheap creatures with power less than 3', 'usd<=10 pow<3'],
  ])('interprets %s once', async (input, prices) => {
    const result = await build(input);
    expect(result.query).toBe((input.includes('creatures') ? 't:creature ' : '') + prices);
  });
});
