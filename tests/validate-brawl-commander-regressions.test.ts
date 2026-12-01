import { describe, expect, it, vi } from 'vitest';
import { ValidateBrawlCommanderTool } from '../src/tools/validate-brawl-commander.js';
import { ScryfallAPIError } from '../src/types/mcp-types.js';

function validBrawlCard(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test-id',
    name: 'Test Card',
    mana_cost: '{3}',
    type_line: 'Legendary Artifact — Vehicle',
    oracle_text: '',
    set_name: 'Test Set',
    rarity: 'rare',
    prices: {},
    legalities: { brawl: 'legal', standardbrawl: 'legal' },
    color_identity: [],
    games: ['arena'],
    ...overrides,
  };
}

describe('ValidateBrawlCommanderTool eligibility regressions', () => {
  it('uses an Arena printing of the same Oracle card when the selected printing is paper-only', async () => {
    const searchCards = vi.fn().mockResolvedValue({
      data: [validBrawlCard({ id: 'arena-printing', games: ['arena'] })],
      has_more: false,
    });
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        id: 'paper-printing',
        oracle_id: 'logical-card',
        games: ['paper'],
      })),
      searchCards,
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(searchCards).toHaveBeenCalledWith({
      query: 'oracleid:logical-card game:arena',
      limit: 1,
      unique: 'cards',
    });
    expect(result.content[0].text).toContain('**Arena Availability:** ✅ Available');
    expect(result.content[0].text).toContain('✅ **VALID COMMANDER**');
  });

  it('keeps a confirmed logical-card Arena absence invalid', async () => {
    const searchCards = vi.fn().mockResolvedValue({ data: [], has_more: false });
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        oracle_id: 'logical-card',
        games: ['paper'],
      })),
      searchCards,
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('**Arena Availability:** ❌ Not Available');
    expect(result.content[0].text).toContain('Card is not available in Arena');
  });

  it('reports an Arena resolution failure instead of treating it as confirmed absence', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        oracle_id: 'logical-card',
        games: ['paper'],
      })),
      searchCards: vi.fn().mockRejectedValue(new ScryfallAPIError('Service unavailable', 503)),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Scryfall API error: Service unavailable');
    expect(result.content[0].text).not.toContain('Card is not available in Arena');
  });

  it('does not report a successfully fetched card as missing when Arena resolution returns 404', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        oracle_id: 'logical-card',
        games: ['paper'],
      })),
      searchCards: vi.fn().mockRejectedValue(new ScryfallAPIError('No Arena printing found', 404)),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Scryfall API error: No Arena printing found');
    expect(result.content[0].text).not.toContain('Card not found:');
  });

  it('accepts a legendary Vehicle without printed power and toughness', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard()),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.content[0].text).toContain('✅ **VALID COMMANDER**');
  });

  it('does not accept a Spacecraft without printed power and toughness', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({ type_line: 'Legendary Artifact — Spacecraft' })),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.content[0].text).toContain('❌ **INVALID COMMANDER**');
    expect(result.content[0].text).toContain('printed power/toughness boxes');
  });

  it('reports only the missing legend requirement for an otherwise eligible Vehicle', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({ type_line: 'Artifact — Vehicle' })),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.content[0].text).toContain('Card must be legendary');
    expect(result.content[0].text).not.toContain('Card must be a creature or planeswalker');
  });

  it('evaluates a double-faced card from its front face', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        type_line: 'Legendary Artifact — Spacecraft // Legendary Creature — Construct',
        card_faces: [
          { name: 'Front', type_line: 'Legendary Artifact — Spacecraft', power: '5', toughness: '5' },
          { name: 'Back', type_line: 'Legendary Creature — Construct' },
        ],
      })),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'standardbrawl' });

    expect(result.content[0].text).toContain('✅ **VALID COMMANDER**');
  });

  it('does not use an eligible back face to qualify an ineligible front face', async () => {
    const tool = new ValidateBrawlCommanderTool({
      getCard: vi.fn().mockResolvedValue(validBrawlCard({
        type_line: 'Legendary Enchantment // Legendary Creature — Spirit',
        card_faces: [
          { name: 'Front', type_line: 'Legendary Enchantment' },
          { name: 'Back', type_line: 'Legendary Creature — Spirit' },
        ],
      })),
    } as never);

    const result = await tool.execute({ card_identifier: 'Test Card', format: 'brawl' });

    expect(result.content[0].text).toContain('❌ **INVALID COMMANDER**');
  });
});
