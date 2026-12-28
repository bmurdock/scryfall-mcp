import { readFileSync } from 'fs';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { ValidationError } from '../types/mcp-types.js';
import { rulesOutput } from '../types/tool-outputs.js';
import { mcpLogger } from '../services/logger.js';
import { currentRequestSignal } from '../services/request-context.js';
import { validateCount } from '../utils/validators.js';

const RULES_PATH = fileURLToPath(new URL('../../mtgrules.txt', import.meta.url));
const MAX_QUERY_LENGTH = 2000;
const MAX_QUERY_TERMS = 32;
const EFFECTIVE_DATE_PATTERN = /^These rules are effective as of (.+)\.$/m;
const WORD_START_PATTERN = /^[\p{L}\p{M}\p{N}_]/u;

function ruleSearchTerms(query: string): string {
  const question = query.toLowerCase().replace(/\?+$/, '').trim();
  const subject = question.match(/^(?:what (?:does|do)|how (?:does|do)) (.+) (?:do|mean|work)$/)?.[1]
    ?? question.replace(/^what (?:is|are) /, '');
  return subject.replace(/^rule (?=\d{3}\b)/, '').trim() || query;
}

/**
 * MCP Tool for searching Magic: The Gathering comprehensive rules
 */
export class QueryRulesTool {
  readonly name = 'query_rules';
  readonly outputSchema = rulesOutput;
  readonly description = 'Search Magic: The Gathering comprehensive rules for specific interactions and rule clarifications';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string',
        maxLength: MAX_QUERY_LENGTH,
        description: 'Search term or rules question'
      },
      section: {
        type: 'string',
        description: 'Specific rule section (e.g., "7" for Additional Rules)',
        pattern: '^[1-9]\\d*$'
      },
      context_lines: {
        type: 'integer',
        default: 3,
        minimum: 1,
        maximum: 10,
        description: 'Lines of context around matches'
      },
      exact_match: {
        type: 'boolean',
        default: false,
        description: 'Require exact phrase matching'
      }
    },
    required: ['query']
  };

  private rulesContent: string | null = null;
  private rulesLines: string[] = [];
  private rulesEffectiveDate: string | null = null;

  constructor() {
    this.loadRulesFile();
  }

  private isValidParams(
    value: unknown
  ): value is {
    query: string;
    section?: string;
    context_lines?: number;
    exact_match?: boolean;
  } {
    return !!value && typeof value === 'object';
  }

  /**
   * Load the MTG rules file into memory
   */
  private loadRulesFile(): void {
    try {
      this.rulesContent = readFileSync(RULES_PATH, 'utf-8');
      this.rulesLines = this.rulesContent.split('\n');
      this.rulesEffectiveDate = this.rulesContent.match(EFFECTIVE_DATE_PATTERN)?.[1] ?? null;
    } catch (error) {
      mcpLogger.warn({ operation: 'rules_load', error }, 'Could not load MTG rules file');
      this.rulesContent = null;
      this.rulesLines = [];
      this.rulesEffectiveDate = null;
    }
  }

  /**
   * Validate parameters using Zod-like validation
   */
  private validateParams(args: unknown): {
    query: string;
    section?: string;
    context_lines: number;
    exact_match: boolean;
  } {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    if (!this.isValidParams(args)) {
      throw new ValidationError('Invalid parameters');
    }

    const params = args;

    if (!params.query || typeof params.query !== 'string' || params.query.trim().length === 0) {
      throw new ValidationError('Query is required and must be a non-empty string');
    }

    if (params.query.length > MAX_QUERY_LENGTH) {
      throw new ValidationError(`Query cannot exceed ${MAX_QUERY_LENGTH} characters`);
    }
    if (new Set(params.query.toLowerCase().trim().split(/\s+/)).size > MAX_QUERY_TERMS) {
      throw new ValidationError(`Query cannot exceed ${MAX_QUERY_TERMS} distinct words`);
    }

    if (params.section && (typeof params.section !== 'string' || !/^[1-9]\d*$/.test(params.section))) {
      throw new ValidationError('Section must be a positive number as string');
    }

    const contextLines = validateCount(params.context_lines, 'Context lines', this.inputSchema.properties.context_lines);

    const exactMatch = params.exact_match ?? false;
    if (typeof exactMatch !== 'boolean') {
      throw new ValidationError('Exact match must be a boolean');
    }

    return {
      query: params.query.trim(),
      section: params.section,
      context_lines: contextLines,
      exact_match: exactMatch
    };
  }

  /**
   * Search for rules matching the query
   */
  private async searchRules(params: {
    query: string;
    section?: string;
    context_lines: number;
    exact_match: boolean;
  }): Promise<{
    results: Array<{
      lineNumber: number;
      line: string;
      context: string[];
      section: string;
    }>;
    totalMatches: number;
  }> {
    if (!this.rulesContent || this.rulesLines.length === 0) {
      return { results: [], totalMatches: 0 };
    }

    const results: Array<{
      lineNumber: number;
      line: string;
      context: string[];
      section: string;
    }> = [];
    let totalMatches = 0;
    const terms = params.exact_match ? params.query : ruleSearchTerms(params.query);
    const ruleNumber = /^(\d{3}(?:\.\d+[a-z]?)?)\.?$/i.exec(terms)?.[1].toLowerCase();
    let preferredNumber = ruleNumber;
    let preferredCount = 0;

    // Create search pattern
    let matches: (line: string) => boolean;
    if (params.exact_match) {
      // Exact phrase match, case insensitive
      const phrase = params.query.toLowerCase();
      matches = line => line.toLowerCase().includes(phrase);
    } else if (ruleNumber) {
      // A parent rule includes lettered subrules. 702.9 must not select 702.90.
      const number = ruleNumber.replace('.', '\\.');
      const pattern = new RegExp('\\b' + number + (/[a-z]$/.test(number) ? '\\b' : '(?!\\d)'), 'i');
      matches = line => pattern.test(line);
    } else {
      // Each literal term scans the line once; avoid repeated suffix scans from
      // unanchored lookaheads when a later term is absent.
      const words = [...new Set(terms.split(/\s+/).filter(Boolean))];
      const patterns = words.map(word => new RegExp(
        `${WORD_START_PATTERN.test(word) ? '(?<![\\p{L}\\p{M}\\p{N}_])' : ''}${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        'iu'
      ));
      matches = line => patterns.every(pattern => pattern.test(line));
    }

    // Track the document region separately from numbered rules. The contents
    // repeats chapter and section headings, while glossary definitions can
    // contain numbered lists that are not rules sections.
    let currentRegion: 'Introduction' | 'Contents' | 'Rules' | 'Glossary' | 'Credits' = 'Introduction';
    let gameConceptsHeadingCount = 0;
    let currentChapter = '';
    let currentRuleSection = '';

    for (let i = 0; i < this.rulesLines.length; i++) {
      if (i % 256 === 0) {
        await yieldToEventLoop();
        currentRequestSignal()?.throwIfAborted();
      }
      const line = this.rulesLines[i];

      if (line === 'Contents') {
        currentRegion = 'Contents';
      } else if (currentRegion === 'Contents' && line === '1. Game Concepts') {
        gameConceptsHeadingCount++;
        if (gameConceptsHeadingCount === 2) {
          currentRegion = 'Rules';
        }
      } else if (currentRegion === 'Rules' && line === 'Glossary') {
        currentRegion = 'Glossary';
      } else if (currentRegion === 'Glossary' && line === 'Credits') {
        currentRegion = 'Credits';
      }

      if (currentRegion === 'Rules') {
        const chapterMatch = line.match(/^(\d{1,2})\.\s/);
        const ruleSectionMatch = line.match(/^(\d{3})\.\s/);
        if (chapterMatch) {
          currentChapter = chapterMatch[1];
          currentRuleSection = '';
        } else if (ruleSectionMatch) {
          currentRuleSection = ruleSectionMatch[1];
        }
      }

      // Skip if section filter is specified and doesn't match
      const sectionMatches = params.section && (
        currentRegion === 'Rules' && (
          params.section === currentChapter ||
          params.section === currentRuleSection
        )
      );
      if (params.section && !sectionMatches) {
        continue;
      }

      // Check if line matches search pattern
      if (matches(line)) {
        totalMatches++;
        // References can fill the entire window before the rule itself appears.
        const numbered = currentRegion === 'Rules' && line.match(/^(\d{3}(?:\.\d+[a-z]?)?)\.?\s+(.+)$/i);
        if (numbered && !preferredNumber && !params.exact_match && numbered[2].toLowerCase() === terms) {
          preferredNumber = numbered[1];
        }
        const number = numbered && numbered[1].toLowerCase();
        const definition = number && number === preferredNumber;
        const subrule = number && preferredNumber && number.replace(/[a-z]$/, '') === preferredNumber;
        if (!definition && (!subrule || preferredCount >= 10) && results.length >= 10) {
          continue;
        }

        // Get context lines
        const contextStart = Math.max(0, i - params.context_lines);
        const contextEnd = Math.min(this.rulesLines.length - 1, i + params.context_lines);
        
        const context: string[] = [];
        for (let j = contextStart; j <= contextEnd; j++) {
          const contextLine = this.rulesLines[j];
          if (j === i) {
            // Mark the matching line
            context.push(`>>> ${contextLine}`);
          } else {
            context.push(`    ${contextLine}`);
          }
        }

        const hit = {
          lineNumber: i + 1,
          line: line,
          context: context,
          section: currentRegion === 'Rules' ? currentRuleSection || currentChapter : currentRegion
        };
        if (definition || subrule) {
          results.splice(definition ? 0 : preferredCount, 0, hit);
          preferredCount++;
          if (results.length > 10) results.pop();
        } else {
          results.push(hit);
        }
      }
    }

    return { results, totalMatches };
  }

  async execute(args: unknown) {
    try {
      // Check if rules file is available
      if (!this.rulesContent) {
        return {
          content: [
            {
              type: 'text',
              text: 'MTG rules file is not available. Please ensure mtgrules.txt is present in the project root.'
            }
          ],
          isError: true
        };
      }

      // Validate parameters
      const params = this.validateParams(args);

      // Search for matching rules
      const { results, totalMatches } = await this.searchRules(params);
      const structuredContent = {
        query: params.query, total_matches: totalMatches, effective_date: this.rulesEffectiveDate,
        results: results.map(({ lineNumber, ...hit }) => ({ line_number: lineNumber, ...hit })),
      };

      // Handle no results
      if (results.length === 0) {
        let message = `No rules found matching "${params.query}"`;
        if (params.section) {
          message += ` in section ${params.section}`;
        }
        message += '. Try adjusting your search terms or removing section filters.';

        return {
          structuredContent,
          content: [
            {
              type: 'text',
              text: message + this.formatCorpusMetadata()
            }
          ]
        };
      }

      // Format results
      let responseText = `Found ${totalMatches} rule${totalMatches === 1 ? '' : 's'} matching "${params.query}"`;
      if (params.section) {
        responseText += ` in section ${params.section}`;
      }
      responseText += ':\n\n';

      for (const result of results) {
        responseText += `**Section ${result.section}, Line ${result.lineNumber}:**\n`;
        responseText += result.context.join('\n') + '\n\n';
      }

      if (totalMatches > results.length) {
        responseText += `... and ${totalMatches - results.length} more results. Refine your search for more specific results.\n`;
      }

      return {
        structuredContent,
        content: [
          {
            type: 'text',
            text: responseText.trimEnd() + this.formatCorpusMetadata()
          }
        ]
      };

    } catch (error) {
      // Handle validation errors
      if (error instanceof ValidationError) {
        return {
          content: [
            {
              type: 'text',
              text: `Validation error: ${error.message}`
            }
          ],
          isError: true
        };
      }

      // Generic error handling
      return {
        content: [
          {
            type: 'text',
            text: `Unexpected error: ${error instanceof Error ? error.message : 'Unknown error occurred'}`
          }
        ],
        isError: true
      };
    }
  }

  private formatCorpusMetadata(): string {
    return this.rulesEffectiveDate
      ? `\n\n**Rules corpus effective:** ${this.rulesEffectiveDate}`
      : '';
  }
}
