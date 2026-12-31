import { describe, expect, it, vi } from 'vitest';
import { BuildScryfallQueryTool } from '../src/tools/build-scryfall-query.js';
import { SearchCardsTool } from '../src/tools/search-cards.js';
import { withRequestSignal } from '../src/services/request-context.js';
import { expectLog } from './helpers/expected-logs.js';

async function build(natural_query: string, options = {}, responses: (number | Error)[] = []) {
  const searchCards = vi.fn(async (_request: { query: string; limit: number }) => {
    const value = responses.shift();
    if (value instanceof Error) throw value;
    return { total_cards: value ?? 7, data: [] };
  });
  const result = await new BuildScryfallQueryTool({ searchCards } as never).execute({ natural_query, ...options });
  const text = result.content[0].text;
  const query = text.match(/Generated Scryfall Query:\*\*\n`([^`]+)`/)?.[1];
  const alternates = [...text.matchAll(/• `([^`]+)`/g)].map(match => match[1]);
  return { text, query, alternates, searchCards, error: result.isError };
}

describe('player questions with mandatory qualifiers', () => {
  it.each([
    ['green creature spells under $5', 'c:g t:creature is:spell usd<5'],
    ['noncreature spells', 'is:spell -t:creature'],
    ['permanent spells', 'is:spell is:permanent'],
    ['nonpermanent spells', 'is:spell -is:permanent'],
    ['red permanents', 'c:r is:permanent'],
    ['instants or permanents', '(t:instant OR is:permanent)'],
    ['non-legendary creatures', 't:creature -t:legendary'],
    ['no basic lands', 't:land -t:basic'],
    ['blue creatures with no flying', 'c:u t:creature -kw:flying'],
    ['blue creatures with hexproof', 'c:u t:creature kw:hexproof'],
    ['no red or blue creatures', '-c:r -c:u t:creature'],
    ['mono-red or mono-blue creatures', '(c=r OR c=u) t:creature'],
    ['mono blue or mono green creatures', '(c=u OR c=g) t:creature'],
    ['red creatures with mana value between 2 and 4', 'c:r t:creature cmc>=2 cmc<=4'],
    ['creatures with mana value 2 to 4', 't:creature cmc>=2 cmc<=4'],
    ['creatures with power >= 4', 't:creature pow>=4'],
    ['creatures with power 4+', 't:creature pow>=4'],
    ['blue creatures with mana value 2–4', 'c:u t:creature cmc>=2 cmc<=4'],
    ['blue creatures that cost 3 or less mana', 'c:u t:creature cmc<=3'],
    ["blue creatures that don't have flying", 'c:u t:creature -kw:flying'],
    ['creatures with toughness 2-4', 't:creature tou>=2 tou<=4'],
    ['creatures that cost between 2 and 4 dollars', 't:creature usd>=2 usd<=4'],
  ])('tests exactly the requested constraints for %s', async (text, expected) => {
    const r = await build(text, { test_query: true });
    expect(r.query).toBe(expected);
    expect(r.searchCards).toHaveBeenCalledWith({ query: expected, limit: 1 });
    expect(r.text).not.toContain('Partial interpretation');
  });

  it.each([
    'red creatures or blue instants', 'mono-red or blue creatures',
    'creatures with no activated abilities', 'not goblins', 'blue creatures with flying or ninjutsu',
    'creatures with power between 4 and 2', 'creatures with power != 4',
    'creatures with +1/+1 counters', 'mono-red creatures and mono-blue instants',
    'creatures or instants and lands or artifacts',
  ])('asks for clarification before testing an unsafe translation of %s', async text => {
    const r = await build(text, { test_query: true });
    expect(r.error).toBe(true);
    expect(r.query).toBeUndefined();
    expect(r.searchCards).not.toHaveBeenCalled();
  });

  it.each([
    'blue creatures with no infect', 'creatures without ninjutsu', 'creatures with ninjutsu or flying',
    'creatures with infect except blue', 'avoid creatures with infect', 'black creatures preferably with toxic',
    'rare creatures with ninjutsu', 'cards that do not give creatures infect', 'cards that give creatures infect usd>10',
  ])('does not test a fallback that could drop a condition in %s', async text => {
    const result = await build(text, { test_query: true });
    expect(result.searchCards).not.toHaveBeenCalled();
  });

  it('retains explicit format and budget when testing a keyword fallback', async () => {
    const result = await build('creatures with ninjutsu', {
      format: 'modern', price_budget: { max: 3, currency: 'usd' }, test_query: true, include_alternatives: true,
    });
    for (const clause of ['f:modern', 'usd<=3', 't:creature', 'o:ninjutsu']) expect(result.query).toContain(clause);
    expect(result.alternates).toEqual([]);
    expect(result.searchCards).toHaveBeenCalledTimes(1);
  });

  it('tests a literal keyword fallback without dropping the creature requirement', async () => {
    const r = await build('creatures with ninjutsu', { test_query: true });
    expect(r.text).toContain('Partial interpretation');
    expect(r.query).toContain('t:creature');
    expect(r.query).toContain('o:ninjutsu');
    expect(r.searchCards).toHaveBeenCalledWith({ query: r.query, limit: 1 });
  });

  it.each([
    ['rare blue instants', 'rare'],
    ['blue creatures, preferably with landfall', 'landfall'],
    ['artifacts that produce mana', 'produce mana'],
  ])('identifies unhandled words in %s even with explanations disabled', async (input, missing) => {
    const r = await build(input, { test_query: true, explain_mapping: false });
    expect(r.text).toContain('Partial interpretation');
    expect(r.text).toContain(missing);
    expect(r.text).not.toContain('confidence (heuristic): high');
    expect(r.searchCards).not.toHaveBeenCalled();
  });
});

describe('existing public query guarantees', () => {
  it.each([
    [{ format: 'modern' }, 'f:modern'],
    [{ price_budget: { max: 0, currency: 'eur' } }, 'eur<=0'],
  ] as const)('uses %j as the required filter when only a preference is named', async (options, required) => {
    const result = await build('cards, preferably blue', { ...options, test_query: true });
    expect(result.query).toBe(required);
    expect(result.alternates.some(query => query.includes('c:u') && query.includes(required))).toBe(true);
    expect(result.searchCards).toHaveBeenCalledTimes(1);
    expect(result.searchCards).toHaveBeenCalledWith(expect.objectContaining({ query: required }));
  });

  it.each([
    ['cards, preferably blue', {}],
    ['cards, preferably zzzzz', { format: 'modern' }],
  ] as const)('avoids a broad search without both an anchor and a recognized preference for %s', async (input, options) => {
    const result = await build(input, { ...options, test_query: true });
    expect(result.query).toBeUndefined();
    expect(result.searchCards).not.toHaveBeenCalled();
  });

  it('performs no implicit search and preserves the structured restrictions on every suggestion', async () => {
    const r = await build('red or blue creatures', { format: 'legacy', price_budget: { max: 1.5, currency: 'eur' } });
    expect(r.searchCards).not.toHaveBeenCalled();
    expect(r.alternates.length).toBeGreaterThan(0);
    for (const query of [r.query, ...r.alternates]) {
      expect(query).toContain('f:legacy');
      expect(query).toContain('eur<=1.5');
    }
    expect(r.query).toContain('(c:r OR c:u)');
  });

  it('round trips the usage example through search_cards with the requested limit', async () => {
    const r = await build('artifact creatures with flying and cycling', { max_results: 12 });
    const usage = JSON.parse(r.text.split('```json')[1].split('```')[0]);
    const searchCards = vi.fn().mockResolvedValue({ total_cards: 0, data: [] });
    await new SearchCardsTool({ searchCards } as never).execute(usage.arguments);
    expect(searchCards).toHaveBeenCalledWith(expect.objectContaining({ query: r.query, limit: 12 }));
  });
});

describe('primary intent across extraction, optimization, testing and explanation', () => {
  it.each(['mana value', 'mana cost', 'cmc'])('keeps numeric %s separate from archetype hints', async label => {
    const plain = await build('blue creatures with cmc less than 2');
    expect(plain.query).toBe('c:u t:creature cmc<2');
    for (const prefix of ['', 'control ']) {
      const r = await build(prefix + 'blue\ncreatures with ' + label + ' less than 2');
      expect(r.query).toBe(plain.query);
      expect(r.text).toContain('cmc <2');
    }
  });

  it.each(['{2}{U}{U}', '2UU'])('keeps a specific mana cost %s distinct from mana value', async cost => {
    const r = await build('creatures with mana cost ' + cost + ' and mana value 4');
    expect(r.query).toContain('mana=2UU');
    expect(r.query).toContain('cmc=4');
    expect(r.query).not.toContain('cmc=2');
    expect(r.text).toContain('mana cost 2UU');
  });

  it.each(['cmc', 'power', 'toughness'])('intersects repeated %s bounds independent of order', async label => {
    const op = { cmc: 'cmc', power: 'pow', toughness: 'tou' }[label]!;
    const parts = [label + ' greater than 2', label + ' at most 5', label + ' at least 2'];
    for (const order of [parts, [...parts].reverse()]) {
      expect((await build('creatures with ' + order.join(' and '))).query).toBe('t:creature ' + op + '>2 ' + op + '<=5');
    }
  });

  it.each([
    ['creatures with power less than 3 and power at least 3', 'power'],
    ['creatures with cmc 4 and cmc 5', 'mana'],
    ['creatures over $6', 'usd'],
    ['noncreature creatures', 'type'],
    ['blue and not blue creatures', 'color'],
    ['modern legacy creatures', 'format'],
    ['modern and legacy or vintage creatures', 'format'],
  ])('diagnoses conflicting or ambiguous %s before network work', async (input, field) => {
    const r = await build(input, { price_budget: { max: 6 }, test_query: true });
    expect(r.error).toBe(true);
    expect(r.text.toLowerCase()).toContain(field);
    expect(r.searchCards).not.toHaveBeenCalled();
  });

  it('distinguishes explicit preferences from requirements and inference', async () => {
    const r = await build('blue creatures, preferably under $3');
    expect(r.query).toBe('c:u t:creature');
    expect(r.alternates).toContain('c:u t:creature usd<3');
    expect(r.text).toMatch(/preference/i);
    expect((await build('blue creatures under $3')).query).toContain('usd<3');
    expect((await build('blue creatures with mana value at most 2')).query).toBe('c:u t:creature cmc<=2');
  });

  it('distinguishes conjunction, disjunction and negation in the query and explanation', async () => {
    for (const spelling of ['noncreature', 'non-creature']) {
      const r = await build(spelling + ' cards', { optimize_for: 'recall' });
      expect(r.query).toBe('-t:creature');
      expect(r.text).toContain('not creature');
      expect(r.alternates.join(' ')).not.toContain('planeswalker');
    }
    const either = await build('creatures or instants');
    expect(either.query).toMatch(/^\(t:creature OR t:instant\)$/);
    expect(either.text).toContain('creature or instant');
    expect((await build('artifact creatures')).text).toMatch(/creature cards and artifact cards|artifact cards and creature cards/);
  });

  it.each([
    ['standard brawl', 'f:standardbrawl'], ['historic brawl', 'f:brawl'],
    ['standard', 'f:standard'], ['modern and legacy', 'f:modern f:legacy'],
    ['modern or legacy', '(f:modern OR f:legacy)'], ['edh and commander', 'f:commander'],
    ['modern and not legacy', 'f:modern -f:legacy'],
  ])('preserves format intent for %s', async (format, clause) => {
    const r = await build('creatures for ' + format);
    expect(r.query).toBe('t:creature ' + clause);
    expect(r.text).not.toContain('Detected Ambiguities');
  });

  it('intersects structured legality with text and rejects direct exclusions', async () => {
    expect((await build('modern creatures', { format: 'legacy' })).query).toBe('t:creature f:modern f:legacy');
    expect((await build('modern or legacy creatures', { format: 'modern' })).query).toBe('t:creature f:modern');
    expect((await build('not modern creatures', { format: 'modern' })).error).toBe(true);
    expect((await build('creatures', { format: 'standardbrawl' })).query).toContain('f:standardbrawl');
  });

  it.each(['usd', 'eur', 'tix'])('retains complete %s tokens and distinguishes strict bounds', async currency => {
    for (const amount of ['2.5', '2.50']) {
      const r = await build('creatures under ' + amount + ' ' + currency);
      expect(r.query).toBe('t:creature ' + currency + '<2.5');
      expect((await build('creatures at most ' + amount + ' ' + currency)).query).toBe('t:creature ' + currency + '<=2.5');
    }
    const r = await build('creatures under 6 ' + currency, { price_budget: { max: 3, currency } });
    expect(r.query).toBe('t:creature ' + currency + '<=3');
    expect(r.text.split('**Explanation:**')[1].split('\n\n')[0]).toContain('<=');
  });

  it('keeps changes to eligibility separate from pagination and verification', async () => {
    const input = 'creatures with cmc 4 and power at least 3 and toughness less than 6 under $1.50';
    const primary = 't:creature usd<1.5 cmc=4 pow>=3 tou<6';
    for (const optimize_for of ['precision', 'recall', 'discovery', 'budget']) {
      for (const total of [0, 14, 500]) {
        const r = await build(input, { optimize_for, test_query: true, max_results: 10 }, [total, 7]);
        expect(r.query).toBe(primary);
        expect(r.searchCards).toHaveBeenNthCalledWith(1, { query: primary, limit: 1 });
        expect(r.searchCards.mock.calls.length).toBeLessThanOrEqual(2);
        expect(r.text).toContain(total + ' cards');
        expect(r.text).not.toMatch(/\d+%/);
        if (total !== 14) {
          expect(r.text).toMatch(total ? /narrower alternative/i : /broader alternative/i);
          expect(r.searchCards).toHaveBeenNthCalledWith(2, { query: r.alternates[0], limit: 1 });
          expect(r.text).toContain('7 cards');
        }
      }
    }
  });

  it('keeps recall monotone for zero and never tests hidden alternatives', async () => {
    const r = await build('creatures with power at least 0', { optimize_for: 'recall', include_alternatives: false, test_query: true }, [0]);
    expect(r.query).toBe('t:creature pow>=0');
    expect(r.searchCards).toHaveBeenCalledTimes(1);
    expect(r.text).not.toContain('pow>=1');
  });

  it('reports an unavailable initial verification independently of heuristic confidence', async () => {
    expectLog('warn', 'Query testing failed');
    const r = await build('modern blue creatures', { test_query: true }, [new Error('offline')]);
    expect(r.query).toBe('c:u t:creature f:modern');
    expect(r.text).toMatch(/verification unavailable/i);
    expect(r.text).not.toContain('%');
    expect(r.searchCards).toHaveBeenCalledTimes(1);
  });

  it('keeps primary counts separate from an unavailable alternative verification', async () => {
    expectLog('warn', 'Adjusted query testing failed');
    const r = await build('creatures with cmc 4', { test_query: true }, [0, new Error('offline')]);
    expect(r.text).toContain('0 cards');
    expect(r.text).toMatch(/alternative.*verification unavailable/i);
    expect(r.query).toBe('t:creature cmc=4');
  });

  it('does not turn cancellation into a verified result or schedule follow-up searches', async () => {
    const abort = new AbortController();
    const searchCards = vi.fn(async () => { abort.abort(); throw abort.signal.reason; });
    const tool = new BuildScryfallQueryTool({ searchCards } as never);
    await expect(withRequestSignal(abort.signal, () => tool.execute({ natural_query: 'creatures with cmc 4', test_query: true })))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(searchCards).toHaveBeenCalledTimes(1);
  });
});

describe('offline strategy and verification matrix', () => {
  const cases = [
    ['blue creatures with power at least 3', 'c:u t:creature pow>=3'],
    ['non-creature cards with cmc at most 3', '-t:creature cmc<=3'],
    ['control creatures with mana value less than 2', 't:creature cmc<2'],
    ['red or blue artifacts with toughness at least 1', '(c:r OR c:u) t:artifact tou>=1'],
    ['modern instants with power at least 0', 't:instant f:modern f:legacy pow>=0'],
    ['creatures with mana cost {2}{U}', 't:creature mana=2U'],
  ];
  it.each(['usd', 'eur', 'tix'])('keeps structured %s budgets and formats across 144 scenarios', async currency => {
    for (const optimize_for of ['precision', 'recall', 'discovery', 'budget']) {
      for (const [input, expected] of cases) {
        for (const outcome of ['disabled', 'empty', 'ordinary', 'large', 'offline', 'recount'] as const) {
          const failure = new Error('unavailable');
          const responses = { disabled: [], empty: [0, 9], ordinary: [10], large: [250, 9], offline: [failure], recount: [0, failure] }[outcome]!;
          const retry = input.startsWith('blue') && ['empty', 'recount'].includes(outcome);
          if (retry && outcome === 'recount') expectLog('warn', 'Adjusted query testing failed');
          if (outcome === 'offline') expectLog('warn', 'Query testing failed');
          const r = await build(input, {
            optimize_for, test_query: outcome !== 'disabled', format: 'legacy', price_budget: { max: 1.5, currency },
          }, responses);
          const primary = expected.includes('f:legacy') ? expected : expected + ' f:legacy';
          expect(r.query, input).toBe(primary + ' ' + currency + '<=1.5');
          expect(r.searchCards).toHaveBeenCalledTimes(outcome === 'disabled' ? 0 : retry ? 2 : 1);
          if (retry) {
            expect(r.alternates[0]).toContain('pow>=2');
            expect(r.text).toMatch(outcome === 'recount' ? /alternative.*verification unavailable/i : /alternative.*9 cards/i);
          }
          expect(r.alternates.length).toBeGreaterThan(0);
          for (const alt of r.alternates) {
            expect(alt).toContain('f:legacy');
            expect(alt).toContain(currency + '<=1.5');
            if (input.startsWith('non-')) expect(alt).toContain('-t:creature');
          }
          const usage = JSON.parse(r.text.split('```json')[1].split('```')[0]);
          expect(usage.arguments).toEqual({ query: r.query, limit: 20 });
        }
      }
    }
  });

  it.each([
    ['creatures with mana cost {W/U}', 'mana cost'],
    ['creatures with power 2 or 3', 'power'],
    ['creatures with mana cost 2U and mana value 4', 'mana'],
    ['creatures with power 3 or power 4', 'power'],
  ])('diagnoses unsupported or incompatible constraints in %s', async (input, label) => {
    const result = await build(input, { test_query: true });
    expect(result.error).toBe(true);
    expect(result.text.toLowerCase()).toContain(label);
    expect(result.searchCards).not.toHaveBeenCalled();
  });

  it('keeps prices distinct from shared-subject comparisons', async () => {
    const r = await build('creatures with power at least 2 and under 5 tix');
    expect(r.query).toBe('t:creature tix<5 pow>=2');
    expect((await build('creatures with power at least 2 and less than 5')).query).toBe('t:creature pow>=2 pow<5');
  });

  it('keeps type alternatives grouped when suggesting broader choices', async () => {
    const r = await build('creatures or instants', { optimize_for: 'recall' });
    expect(r.alternates[0]).toBe('(t:creature OR t:planeswalker OR t:instant)');
  });

  it('keeps explicitly excluded types and formats out of every suggestion', async () => {
    const r = await build('creatures but not artifacts in modern and not legacy');
    expect(r.query).toBe('t:creature -t:artifact f:modern -f:legacy');
    for (const alt of r.alternates) {
      expect(alt).toContain('-t:artifact');
      expect(alt).toContain('-f:legacy');
    }
  });

  it('does not let inferred choices expand explicit type alternatives', async () => {
    const r = await build('control creatures or artifacts');
    expect(r.query).toBe('(t:creature OR t:artifact)');
    for (const alt of r.alternates) expect(alt).not.toContain('t:instant');
  });
});

describe('bounded composition checks', () => {
  it('lets a structured budget supply the threshold for qualitative budget requests', async () => {
    const r = await build('budget creatures', { price_budget: { currency: 'eur', max: 12 } });
    expect(r.query).toBe('t:creature eur<=12');
    expect(r.text).not.toContain('10 USD');
    expect(r.text.split('**Explanation:**')[1].split('\n\n')[0]).toContain('priced <=€12');
  });

  it('does not borrow an adjacent price marker for a stat or a different currency', async () => {
    expect((await build('power 3 and under $5')).query).toBe('usd<5 pow=3');
    expect((await build('creatures over $5 and under €3')).query).toBe('t:creature eur<3 usd>5');
  });

  it('preserves a required filter even if the preference conflicts', async () => {
    const r = await build('creatures over $5, preferably under $3');
    expect(r.query).toBe('t:creature usd>5');
    expect(r.text).toMatch(/preference.*incompatible/i);
    expect(r.alternates.join(' ')).not.toContain('usd<3');
  });

  it('keeps tighter natural prices when proposing a relaxation subject to a structured budget', async () => {
    const r = await build('creatures with cmc 3 under $1.50', {
      price_budget: { currency: 'usd', max: 2 }, test_query: true,
    }, [0, 3]);
    expect(r.query).toBe('t:creature usd<1.5 cmc=3');
    expect(r.alternates[0]).toBe('t:creature usd<1.5 cmc<=3');
  });

  it('keeps the original decimal threshold and labels the relaxed alternative', async () => {
    const r = await build('modern creatures under $1.50', { test_query: true }, [0, 12]);
    expect(r.query).toContain('usd<1.5');
    expect(r.alternates[0]).toContain('usd<3 ');
    expect(r.text).toContain('priced <$1.5');
    expect(r.text).toContain('Broader alternative');
  });

  it('does not confuse exact mono-color exclusions with excluding that color entirely', async () => {
    const r = await build('red creatures but not mono-red');
    expect(r.query).toContain('c:r');
    expect(r.query).toContain('-c=r');
    expect(r.text).toContain('not exactly red');
  });

  it('rejects fractional search limits instead of returning unusable example parameters', async () => {
    const r = await build('red creatures', { max_results: 1.5, test_query: true });
    expect(r.error).toBe(true);
    expect(r.searchCards).not.toHaveBeenCalled();
  });
});

describe('negative requirements and cost syntax', () => {
  it('carries keyword exclusions into the primary query, explanation and every alternative', async () => {
    const r = await build('creatures with flying without trample');
    expect(r.query).toContain('kw:"flying" -kw:"trample"');
    expect(r.text).toContain('without trample');
    for (const alt of r.alternates) expect(alt).toContain('-kw:"trample"');
  });

  it.each([
    ['creatures with flying but not flying', 'Conflicting requirements'],
    ['creatures with enters the battlefield but not enters the battlefield', 'Conflicting requirements'],
    ['creatures with flying or without trample', 'Use “and” to separate exclusions'],
    ['creatures with flying or no trample', 'Use “and” to separate exclusions'],
  ])('explains incompatible terms without assuming an Oracle text filter for %s', async (input, message) => {
    const r = await build(input, { test_query: true });
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
    expect(r.searchCards).not.toHaveBeenCalled();
  });

  it('does not collapse a hybrid symbol or mixed numeric alternative into a partial filter', async () => {
    for (const input of ['creatures with mana cost 2W/U', 'creatures with mana cost {2}{W/U}', 'creatures with mana value 2 or 3']) {
      const r = await build(input, { test_query: true });
      expect(r.error, input).toBe(true);
      expect(r.searchCards).not.toHaveBeenCalled();
    }
  });

  it('round trips exact cost and compound legality through local search validation', async () => {
    const r = await build('artifacts with mana cost {2}{U} for modern or legacy');
    const usage = JSON.parse(r.text.split('```json')[1].split('```')[0]);
    const searchCards = vi.fn().mockResolvedValue({ total_cards: 0, data: [] });
    await new SearchCardsTool({ searchCards } as never).execute(usage.arguments);
    expect(searchCards).toHaveBeenCalledWith(expect.objectContaining({ query: 't:artifact mana=2U (f:modern OR f:legacy)' }));
  });
});
