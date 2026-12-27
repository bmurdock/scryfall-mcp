import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FindSynergisticCardsTool } from '../src/tools/find-synergistic-cards.js';
import { QueryRulesTool } from '../src/tools/query-rules.js';
import { SearchAlternativesTool } from '../src/tools/search-alternatives.js';
import { SearchCardsTool } from '../src/tools/search-cards.js';
import { SearchFormatStaplesTool } from '../src/tools/search-format-staples.js';
import { SuggestManaBaseTool } from '../src/tools/suggest-mana-base.js';

const getCard = vi.fn(async () => ({
  name: 'Example', id: 'example', type_line: 'Creature', oracle_text: 'Flying', cmc: 2, prices: { usd: '1' },
}));
const searchCards = vi.fn(async () => ({ object: 'list', data: [], total_cards: 0, has_more: false }));
const client = { getCard, searchCards } as never;

const cases = [
  { tool: new QueryRulesTool(), args: { query: '702.185' }, key: 'context_lines', min: 1, max: 10 },
  { tool: new SearchFormatStaplesTool(client), args: { format: 'modern' }, key: 'limit', min: 1, max: 100 },
  { tool: new SearchAlternativesTool(client), args: { target_card: 'Example', direction: 'similar' },
    key: 'limit', min: 1, max: 50 },
  { tool: new FindSynergisticCardsTool(client), args: { focus_card: 'Example' }, key: 'limit', min: 1, max: 50 },
  { tool: new SuggestManaBaseTool(), args: { color_requirements: 'W', average_cmc: 2.5 },
    key: 'deck_size', min: 40, max: 250 },
  { tool: new SearchCardsTool(client), args: { query: 't:creature' }, key: 'limit', min: 1, max: 175 },
  { tool: new SearchCardsTool(client), args: { query: 't:creature' }, key: 'page', min: 1, max: undefined },
];

for (const { tool, args, key, min, max } of cases) {
  describe(tool.name + ' ' + key, () => {
    beforeEach(() => vi.clearAllMocks());

    it('rejects fractional and out-of-bounds counts before looking up cards', async () => {
      for (const value of [min + 0.5, 0, null, '2', ...(max ? [max + 1] : [])]) {
        const result = await tool.execute({ ...args, [key]: value });
        expect(result.isError, String(value)).toBe(true);
        expect(result.content[0].text).toContain('Validation error');
      }
      expect(getCard).not.toHaveBeenCalled();
      expect(searchCards).not.toHaveBeenCalled();
    });

    it('advertises integer bounds and accepts both endpoints and the default', async () => {
      const schema = tool.inputSchema.properties as Record<string, { type: string; minimum: number; maximum?: number }>;
      expect(schema[key]).toMatchObject({ type: 'integer', minimum: min });
      expect(schema[key].maximum).toBe(max);
      for (const value of [undefined, min, ...(max ? [max] : [])]) {
        const result = await tool.execute(value === undefined ? args : { ...args, [key]: value });
        expect(result.isError, result.content[0].text).toBeFalsy();
        expect(result.content[0].text).not.toContain('undefined');
      }
    });
  });
}
