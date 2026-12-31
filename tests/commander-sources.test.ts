import { describe, expect, it, vi } from 'vitest';
import { ScryfallAPIError } from '../src/types/mcp-types.js';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';
import { AnalyzeDeckCompositionTool } from '../src/tools/analyze-deck-composition.js';
import { castingChances, requirements, sourceTarget } from '../src/tools/suggest-mana-base/casting.js';

const cards: Record<string, object> = {
  Chief: { mana_cost: '{2}{B}{R}', color_identity: ['B', 'R'], cmc: 4 },
  Black: { mana_cost: '{B}' },
  Red: { mana_cost: '{R}' },
  Double: { mana_cost: '{1}{B}{B}', cmc: 3 },
  Hybrid: { mana_cost: '{B/R}' },
  Void: { mana_cost: '{C}' },
  Variable: { mana_cost: '{X}{R}' },
  Malformed: { mana_cost: '{B}junk{R}' },
  Mountain: { type_line: 'Basic Land — Mountain' },
  Swamp: { type_line: 'Basic Land — Swamp' },
  Wastes: { type_line: 'Basic Land' },
  Dual: { type_line: 'Land', produced_mana: ['B', 'R'] },
  Tower: { type_line: 'Land', oracle_text: "{T}: Add one mana of any color in your commander's color identity." },
  Slow: { type_line: 'Land', oracle_text: 'Slow enters tapped.\n{T}: Add {B} or {R}.' },
  Modal: { layout: 'modal_dfc', card_faces: [
    { name: 'Modal', type_line: 'Instant', mana_cost: '{B}' },
    { name: 'Back', type_line: 'Land', oracle_text: 'Back enters tapped.\n{T}: Add {R}.' },
  ] },
};
function fixture() {
  const getCard = vi.fn(async ({ identifier }: { identifier: string }) => {
    if (!Object.hasOwn(cards, identifier)) throw new ScryfallAPIError('Missing card', 404);
    return { name: identifier, type_line: 'Instant', prices: {}, color_identity: [], cmc: 1, ...cards[identifier] };
  });
  const client = { getCard };
  return { planner: new SuggestManaBaseTool(client as never), analyzer: new AnalyzeDeckCompositionTool(client as never), getCard };
}
const args = { format: 'commander', color_requirements: 'BR' };

describe('Commander sources', () => {
  it('skips a malformed cost instead of counting isolated symbols', async () => {
    const { planner } = fixture();
    const result = await planner.execute({ ...args, deck_list: 'Malformed\nBlack' });
    const report = result.structuredContent!.mana_sources!;
    expect(report.omitted_spells).toBe(1);
    expect(report.pip_counts).toEqual({ B: 1 });
  });

  it('weights copies, splits hybrids, excludes inactive cards and distinguishes tapped sources from slots', async () => {
    const { planner, getCard } = fixture();
    const deck_list = 'Commander\nChief\nDeck\n3 Black\nDouble\nHybrid\nDual\nSlow\nModal\nTower\nVariable\nSideboard\nRed';
    const result = await planner.execute({ ...args, deck_list });
    expect(getCard.mock.calls.flat().map(call => call.identifier)).not.toContain('Red');
    const report = result.structuredContent!.mana_sources!;
    expect(report).toMatchObject({
      pip_counts: { B: 7.5, R: 1.5 }, land_slots: 4, tapped_slots: 2, trials: 0, casting: [], omitted_spells: 1,
    });
    expect(report.requirements).toEqual(expect.arrayContaining([
      expect.objectContaining({ colors: 'B', turn: 1, target: 24, sources: 3, untapped: 2, shortfall: 22 }),
      expect.objectContaining({ colors: 'B', turn: 3, target: 33, pips: 2, sources: 3 }),
      expect.objectContaining({ colors: 'BR', turn: 1, sources: 4, untapped: 2 }),
    ]));
    expect(result.content[0].text).toContain('Partial list');
  });

  it('skews basics with demand, reserves fixing and respects manual zeroes', async () => {
    const { planner } = fixture();
    const input = { ...args, deck_list: '10 Black\nRed', special_requirements: ['utility_lands'] };
    const auto = (await planner.execute(input)).structuredContent!;
    const { B, R, dual, utility } = auto.color_distribution;
    expect(B).toBeGreaterThan(R);
    expect(R + dual).toBeGreaterThanOrEqual(24);
    expect(B + R + dual + utility).toBe(auto.land_count);
    const manual = await planner.execute({ ...input, color_intensity: { B: 0, R: 10 } });
    expect(manual.structuredContent?.color_distribution.B).toBe(0);
    expect(manual.content[0].text).toContain('Manual color_intensity');
  });

  it('uses a full library for reproducible whole-cost estimates in both tools', async () => {
    const { planner, analyzer } = fixture();
    const deck_list = 'Commander\nChief\nDeck\n24 Swamp\n12 Mountain\n62 Black\nDouble';
    const plan = (await planner.execute({ ...args, deck_list })).structuredContent!;
    const analysis = await analyzer.execute({ format: 'commander', deck_list });
    expect(analysis.structuredContent?.mana_sources).toEqual(plan.mana_sources);
    expect(analysis.structuredContent?.land_estimate?.land_count).toBe(plan.land_count);
    const report = plan.mana_sources!;
    expect(report.trials).toBe(4096);
    const black = report.casting.find(row => row.cost === '{B}')!;
    expect(black.probability).toBeCloseTo(0.9, 1);
    const chief = report.casting.find(row => row.cost === '{2}{B}{R}')!;
    expect(chief.probability).toBeGreaterThan(0.35);
    expect(chief.probability).toBeLessThan(0.65);
    expect(analysis.content[0].text).toContain('On-curve mana');
  });

  it('keeps required colorless distinct from generic and respects partner library size', async () => {
    const { planner } = fixture();
    const result = await planner.execute({ ...args, deck_list: 'Commander\nChief\nBlack\nDeck\nVoid\nWastes\n97 Mountain' });
    expect(result.isError).toBe(true);
    const plan = (await planner.execute({ ...args, deck_list: 'Commander\nChief\nBlack\nDeck\nVoid\nWastes\n96 Mountain' })).structuredContent!;
    expect(plan.mana_sources).toMatchObject({ library_size: 98, pip_counts: { C: 1, B: 2, R: 1 } });
    expect(plan.mana_sources!.requirements).toContainEqual(expect.objectContaining({ colors: 'C', sources: 1 }));
    expect(Object.values(plan.land_recommendations).flat().reduce((sum, row) => sum + row.count, 0)).toBe(plan.land_count);
  });

  it('retains all fixing slots when the colorless allocation rounds to zero Wastes', async () => {
    const { planner } = fixture();
    const result = await planner.execute({ color_requirements: 'B', deck_list: '90 Black\nVoid' });
    const plan = result.structuredContent!;
    expect(plan.color_distribution.C).toBe(0);
    expect(plan.color_distribution.dual).toBe(24);
    expect(Object.values(plan.land_recommendations).flat().reduce((sum, row) => sum + row.count, 0)).toBe(plan.land_count);
  });

  it('infers colors from a marked commander or a separate commander without counting it twice', async () => {
    const { planner } = fixture();
    const deck_list = 'Commander\nChief\nDeck\nBlack\nRed';
    const marked = await planner.execute({ deck_list });
    expect(marked.structuredContent).toMatchObject({
      verification_query: 't:land ci<=br f:commander', mana_sources: { pip_counts: { B: 2, R: 2 } },
    });
    for (const list of [deck_list, 'Black\nRed', 'Chief\nBlack\nRed']) {
      const result = await planner.execute({ commander: 'Chief', deck_list: list });
      expect(result.structuredContent).toEqual(marked.structuredContent);
    }
    expect((await planner.execute({ commander: 'Black', deck_list })).isError).toBe(true);
    expect((await planner.execute({ ...args, format: 'modern', deck_list })).isError).toBe(true);
  });

  it('does not infer a partner library from duplicated commander printings', async () => {
    const getCard = async ({ identifier }: { identifier: string }) => ({
      id: identifier, oracle_id: 'chief', name: 'Chief', mana_cost: '{B}', color_identity: ['B'], prices: {},
    });
    const args = { deck_list: 'Commanders\nChief (ABC) 1\nChief (DEF) 2', format: 'commander' };
    const plan = await new SuggestManaBaseTool({ getCard } as never).execute(args);
    expect(plan.isError).toBe(true);
    const analysis = await new AnalyzeDeckCompositionTool({ getCard } as never).execute(args);
    expect(analysis.structuredContent?.mana_sources).toBeUndefined();
  });

  it('uses explicit colors for Command Tower without treating colorless as a color', async () => {
    const { planner } = fixture();
    const black = await planner.execute({ color_requirements: 'B', deck_list: 'Black\nTower' });
    expect(black.structuredContent?.mana_sources?.requirements).toMatchObject([{ colors: 'B', sources: 1 }]);
    const colorless = await planner.execute({ color_requirements: 'C', deck_list: 'Void\nTower' });
    expect(colorless.structuredContent?.mana_sources?.requirements).toMatchObject([{ colors: 'C', sources: 0 }]);
  });

  it('never offers a plan for unknown cards or impossible lists', async () => {
    const { planner, analyzer } = fixture();
    for (const deck_list of ['101 Swamp', 'Black\nUnknown', 'Sideboard\nBlack', ' ', 'x'.repeat(65537)]) {
      expect((await planner.execute({ ...args, deck_list })).isError).toBe(true);
    }
    const result = await analyzer.execute({ format: 'commander', deck_list: 'Black\nUnknown' });
    expect(result.structuredContent?.recommendations_omitted).toBe(true);
    expect(result.structuredContent?.mana_sources).toBeUndefined();
  });
});

describe('casting model', () => {
  it('needs fewer sources for a later single pip and more for a repeated one', () => {
    expect(sourceTarget(99, 1, 1)).toBe(24);
    expect(sourceTarget(99, 3, 1)).toBe(20);
    expect(sourceTarget(99, 3, 2)).toBe(33);
    expect(requirements(['B', 'BR'])).toEqual([{ colors: 'B', count: 1 }, { colors: 'BR', count: 2 }]);
  });
  it('tracks exact draw probabilities for single, repeated, hybrid and generic costs', () => {
    // Hypergeometric tails for 8, 9 and 10 draws without replacement.
    // For BR use inclusion-exclusion on missing all 18 black or all 12 red sources.
    const sources = (colors: string, n: number) => Array.from({ length: n }, () => ({ colors, tapped: false }));
    const scenarios = [
      { library: 99, lands: sources('B', 24), cost: '{B}', turn: 1, pips: ['B'], exact: 0.901455 },
      { library: 99, lands: sources('B', 18), cost: '{B}{B}', turn: 2, pips: ['B', 'B'], exact: 0.514830 },
      { library: 98, lands: [...sources('B', 18), ...sources('R', 12)], cost: '{B/R}{B/R}', turn: 2, pips: ['BR', 'BR'], exact: 0.827765 },
      { library: 99, lands: sources('C', 36), cost: '{3}', turn: 3, pips: [], exact: 0.780493 },
      { library: 99, lands: [...sources('B', 18), ...sources('R', 12)], cost: '{B}{R}', turn: 2, pips: ['B', 'R'], exact: 0.585719 },
    ];
    for (const { library, lands, exact, ...cost } of scenarios) {
      const estimate = castingChances(library, lands, [cost])[0];
      expect(Math.abs(estimate.probability - exact), cost.cost).toBeLessThan(0.025);
    }
  });

  it('cannot spend one dual twice or play a tapped source on the final turn', () => {
    const dual = { colors: 'BR', tapped: false };
    const tapped = { ...dual, tapped: true };
    const cost = { cost: '{B}{R}', turn: 2, pips: ['B', 'R'] };
    const odds = (lands: typeof dual[]) => castingChances(99, lands, [cost])[0].probability;
    expect(odds([dual, ...Array(98).fill({ colors: 'C', tapped: false })])).toBe(0);
    expect(odds(Array(99).fill(tapped))).toBe(0);
    expect(odds(Array(99).fill(dual))).toBe(1);
    expect(odds([...Array(50).fill(dual), ...Array(49).fill(tapped)])).toBeGreaterThan(0.95);
  });
});
