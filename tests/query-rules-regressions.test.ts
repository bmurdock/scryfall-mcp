import { describe, expect, it } from 'vitest';
import { QueryRulesTool } from '../src/tools/query-rules.js';

describe('QueryRulesTool regressions', () => {
  it.each(['+1/+1 counter', '{T}'])(
    'matches punctuation-leading rule terms by default: %s',
    async query => {
      const result = await new QueryRulesTool().execute({ query });

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('**Rules corpus effective:** November 6, 2026');
      expect(result.content[0].text).toContain('Found');
    }
  );

  it.each(['counter', '702.185'])('keeps ordinary flexible terms prefix-matched: %s', async query => {
    const result = await new QueryRulesTool().execute({ query });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Found');
  });

  it('reports the corpus effective date when there are no matches', async () => {
    const result = await new QueryRulesTool().execute({ query: 'unfindable-rules-token' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('**Rules corpus effective:** November 6, 2026');
    expect(result.content[0].text).toContain('No rules found');
  });
});
