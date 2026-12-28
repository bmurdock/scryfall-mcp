import { describe, expect, it } from 'vitest';
import { calculateLandCount } from '../src/tools/suggest-mana-base/planner.js';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';

it.each([
  ['commander', 'BG', 'budget'],
  ['modern', 'BG', 'moderate'],
  ['standard', 'RG', 'moderate'],
  ['legacy', 'BR', 'no_limit'],
])('limits %s advice to compatible fixing categories', async (format, color_requirements, budget) => {
  const result = await new SuggestManaBaseTool().execute({ format, color_requirements, budget });
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).not.toMatch(/Temple of Epiphany|Tranquil Cove|Hallowed Fountain|Adarkar Wastes|Tundra/);
  expect(result.content[0].text).toContain('search_cards');
});

it('preserves the fixing budget without assuming a land cycle is in Standard', async () => {
  const tool = new SuggestManaBaseTool();
  const standard = await tool.execute({ format: 'standard', color_requirements: 'WU' });
  expect(standard.content[0].text).not.toMatch(/Painlands|Checklands/);
  expect(standard.content[0].text).toContain('4x Additional dual/fixing lands');
  expect(standard.content[0].text).toContain('t:land ci<=wu f:standard');
  const pioneer = await tool.execute({ format: 'pioneer', color_requirements: 'WU' });
  expect(pioneer.content[0].text).toContain('Painlands');
  expect(pioneer.content[0].text).toContain('Checklands');
});

describe('calculateLandCount for Brawl', () => {
  it('recommends Commander-like land counts for 100-card Historic Brawl', () => {
    expect(calculateLandCount({
      color_requirements: 'UR',
      deck_size: 100,
      format: 'brawl',
      strategy: 'combo',
      average_cmc: 2.7,
      budget: 'no_limit',
      special_requirements: [],
    })).toBe(38);
  });

  it('keeps Standard Brawl near 24 lands for 60-card decks', () => {
    expect(calculateLandCount({
      color_requirements: 'UR',
      deck_size: 60,
      format: 'standardbrawl',
      strategy: 'midrange',
      average_cmc: 3,
      budget: 'moderate',
      special_requirements: [],
    })).toBe(24);
  });
});

describe('SuggestManaBaseTool validation', () => {
  const tool = new SuggestManaBaseTool();

  it('rejects deck_size of 0 instead of falling back to default', async () => {
    const result = await tool.execute({
      color_requirements: 'WU',
      deck_size: 0
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Deck size must be between 40 and 250');
  });

  it.each([
    [100, 'commander'],
    [100, 'brawl'],
    [60, 'standardbrawl'],
  ])('uses a %i-card default for %s', async (expectedDeckSize, format) => {
    const result = await tool.execute({ color_requirements: 'WU', format });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`Total Lands:`);
    expect(result.content[0].text).toContain(`/${expectedDeckSize}`);
  });

  it('rejects formats outside the schema enum', async () => {
    const result = await tool.execute({ color_requirements: 'WU', format: 'historic-brawl' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Format must be one of');
  });

  it.each(['', null, false])('rejects a supplied empty or falsy format (%s)', async format => {
    const result = await tool.execute({ color_requirements: 'WU', format } as never);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Format must be one of');
  });

  it('rejects average_cmc values outside schema bounds', async () => {
    const result = await tool.execute({
      color_requirements: 'WU',
      average_cmc: 11
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Average CMC must be between 0 and 10');
  });

  it('rejects out-of-range color_intensity values', async () => {
    const result = await tool.execute({
      color_requirements: 'WU',
      color_intensity: { W: 11 }
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Color intensity for W must be between 0 and 10');
  });
});
