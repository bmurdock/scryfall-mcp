import { describe, expect, it } from 'vitest';
import { QueryRulesTool } from '../src/tools/query-rules.js';

describe('QueryRulesTool regressions', () => {
  it.each(['601.2', '704.5', '601.2f', '702.2', '704'])(
    'puts the numbered definition before references to %s', async query => {
      const { content } = await new QueryRulesTool().execute({ query, context_lines: 1 });
      const hits = content[0].text.split('\n').filter(line => line.startsWith('>>> '));
      expect(hits[0].split(' ')[1].replace(/\.$/, '')).toBe(query);
      expect(hits.length).toBeLessThanOrEqual(10);
      const lineNumbers = content[0].text.match(/Line \d+:/g);
      expect(new Set(lineNumbers).size).toBe(hits.length);
      expect(content[0].text.split('\n')[2]).toContain('Section ' + query.split('.')[0]);
    }
  );

  it('respects the section filter even for an exact rule number', async () => {
    const { content } = await new QueryRulesTool().execute({
      query: '601.2', section: '115', exact_match: true,
    });
    expect(content[0].text).toContain('>>> 115.1a');
    expect(content[0].text).not.toContain('>>> 601.2.');
  });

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

  it('labels matches from the contents, rules body, and glossary accurately', async () => {
    const result = await new QueryRulesTool().execute({
      query: 'Keyword Actions',
      exact_match: true,
      context_lines: 1
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/\*\*Section Contents, Line \d+:\*\*/);
    expect(result.content[0].text).toMatch(/\*\*Section 701, Line \d+:\*\*/);
    expect(result.content[0].text).toMatch(/\*\*Section Glossary, Line \d+:\*\*/);
  });

  it('labels credits independently from the last numbered rule or glossary list item', async () => {
    const result = await new QueryRulesTool().execute({
      query: 'Comprehensive Rules Design and Development',
      exact_match: true,
      context_lines: 1
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toMatch(/\*\*Section Credits, Line \d+:\*\*/);
  });

  it('limits numeric section searches to the numbered rules body', async () => {
    const bodyResult = await new QueryRulesTool().execute({
      query: 'Keyword Actions',
      section: '7',
      exact_match: true,
      context_lines: 1
    });
    const glossaryResult = await new QueryRulesTool().execute({
      query: 'An italicized word with no rules meaning',
      section: '2',
      exact_match: true,
      context_lines: 1
    });

    expect(bodyResult.isError).toBeUndefined();
    expect(bodyResult.content[0].text).toContain('Found 1 rule matching "Keyword Actions"');
    expect(bodyResult.content[0].text).toMatch(/\*\*Section 701, Line \d+:\*\*/);
    expect(bodyResult.content[0].text).not.toContain('Section Contents');
    expect(glossaryResult.isError).toBeUndefined();
    expect(glossaryResult.content[0].text).toContain('No rules found');
  });
});
