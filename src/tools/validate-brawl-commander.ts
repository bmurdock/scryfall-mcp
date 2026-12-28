import { ScryfallClient } from '../services/scryfall-client.js';
import { ValidationError, ScryfallAPIError } from '../types/mcp-types.js';
import { validateCardIdentifier } from '../utils/validators.js';
import { COLORLESS_BRAWL_LANDS, formatBrawlCardPool, formatCard } from '../utils/formatters.js';
import { ScryfallCard } from '../types/scryfall-api.js';
import { brawlOutput } from '../types/tool-outputs.js';
import { cardOracleId } from '../utils/card-identity.js';
import { normalizeLowercaseString, normalizeTrimmedString } from '../utils/input-normalization.js';

interface ValidateBrawlCommanderInput {
  card_identifier: string;
  format: 'brawl' | 'standardbrawl';
}

/**
 * MCP Tool for validating if a card can be a legal Brawl commander
 */
export class ValidateBrawlCommanderTool {
  readonly name = 'validate_brawl_commander';
  readonly outputSchema = brawlOutput;
  readonly description = 'Validate if a card can be a legal commander in Brawl or Standard Brawl formats';

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      card_identifier: {
        type: 'string',
        description: 'Card name, set code+collector number, or Scryfall ID to validate'
      },
      format: {
        type: 'string',
        enum: ['brawl', 'standardbrawl'],
        description: 'Arena format to validate for (brawl = 100 cards, standardbrawl = 60 cards)'
      }
    },
    required: ['card_identifier', 'format']
  };

  constructor(private readonly scryfallClient: ScryfallClient) {}

  /**
   * Validate parameters
   */
  private validateParams(args: unknown): {
    card_identifier: string;
    format: 'brawl' | 'standardbrawl';
  } {
    if (!args || typeof args !== 'object') {
      throw new ValidationError('Invalid parameters');
    }

    const params = args as ValidateBrawlCommanderInput;
    const normalizedIdentifier = normalizeTrimmedString(params.card_identifier);
    const normalizedFormat = normalizeLowercaseString(params.format);

    if (!normalizedIdentifier || typeof normalizedIdentifier !== 'string') {
      throw new ValidationError('Card identifier is required and must be a string');
    }

    if (!normalizedFormat || typeof normalizedFormat !== 'string') {
      throw new ValidationError('Format is required and must be a string');
    }

    const validFormats = ['brawl', 'standardbrawl'];
    if (!validFormats.includes(normalizedFormat)) {
      throw new ValidationError(`Format must be one of: ${validFormats.join(', ')}`);
    }

    return {
      card_identifier: normalizedIdentifier,
      format: normalizedFormat as 'brawl' | 'standardbrawl'
    };
  }

  async execute(args: unknown) {
    let cardFetched = false;
    try {
      // Validate parameters
      const params = this.validateParams(args);

      // Validate card identifier format
      validateCardIdentifier(params.card_identifier);

      // Fetch card data
      const card = await this.scryfallClient.getCard({ identifier: params.card_identifier });
      cardFetched = true;
      const formattedCard = formatCard(card);
      const arenaAvailable = await this.resolveArenaAvailability(card);

      // Validate commander eligibility
      const validation = this.validateCommander(card, params.format, arenaAvailable);

      // Format response
      let responseText = `**Brawl Commander Validation: ${formattedCard.name}**\n\n`;
      responseText += `**Format:** ${params.format === 'brawl' ? 'Brawl (100 cards)' : 'Standard Brawl (60 cards)'}\n`;
      responseText += `**Card Type:** ${formattedCard.type_line}\n`;
      responseText += `**Color Identity:** ${formattedCard.color_identity?.join('') || 'Colorless'}\n`;
      responseText += `**Arena Availability:** ${validation.arenaAvailable ? '✅ Available' : '❌ Not Available'}\n`;
      responseText += `**Format Legality:** ${validation.formatLegal ? '✅ Legal' : '❌ Not Legal'}\n`;
      responseText += `**Commander Eligible:** ${validation.commanderEligible ? '✅ Yes' : '❌ No'}\n\n`;

      if (validation.isValid) {
        responseText += `✅ **VALID COMMANDER**\n\n`;
        responseText += `${formattedCard.name} can be used as a commander in ${params.format === 'brawl' ? 'Brawl' : 'Standard Brawl'}.\n\n`;
        responseText += `**Deck Building Constraints:**\n`;
        responseText += `- Deck size: ${params.format === 'brawl' ? '100' : '60'} cards (including commander)\n`;
        const identity = formattedCard.color_identity?.join('');
        responseText += identity ? `- Color identity: ${identity} only\n` : `- Color identity: Colorless. ${COLORLESS_BRAWL_LANDS}\n`;
        responseText += `- Card pool: ${formatBrawlCardPool(params.format)}\n`;
        responseText += `- Platform: Arena only\n`;
        responseText += `- Singleton: No duplicates except basic lands\n`;
      } else {
        responseText += `❌ **INVALID COMMANDER**\n\n`;
        responseText += `**Issues Found:**\n`;
        validation.issues.forEach(issue => {
          responseText += `- ${issue}\n`;
        });
      }

      return {
        structuredContent: {
          name: formattedCard.name, format: params.format, color_identity: formattedCard.color_identity ?? [],
          is_valid: validation.isValid, commander_eligible: validation.commanderEligible,
          format_legal: validation.formatLegal, arena_available: validation.arenaAvailable, issues: validation.issues,
        },
        content: [
          {
            type: 'text',
            text: responseText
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

      // Handle API errors
      if (error instanceof ScryfallAPIError) {
        let errorMessage = `Scryfall API error: ${error.message}`;
        
        if (error.status === 404 && !cardFetched) {
          const identifier = args && typeof args === 'object' && 'card_identifier' in args
            ? args.card_identifier
            : 'unknown';
          errorMessage = `Card not found: "${typeof identifier === 'string' ? identifier : 'unknown'}". Please check the card name or identifier.`;
        }

        return {
          content: [
            {
              type: 'text',
              text: errorMessage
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

  /**
   * Validate if a card can be a Brawl commander
   */
  private async resolveArenaAvailability(card: ScryfallCard): Promise<boolean> {
    if (card.games?.includes('arena')) {
      return true;
    }

    const oracleId = cardOracleId(card);
    if (!oracleId) {
      return false;
    }

    const arenaPrintings = await this.scryfallClient.searchCards({
      query: `oracleid:${oracleId} game:arena`,
      limit: 1,
      unique: 'cards',
    });
    return arenaPrintings.data.length > 0;
  }

  private validateCommander(
    card: ScryfallCard,
    format: 'brawl' | 'standardbrawl',
    arenaAvailable: boolean,
  ): {
    isValid: boolean;
    commanderEligible: boolean;
    formatLegal: boolean;
    arenaAvailable: boolean;
    issues: string[];
  } {
    const issues: string[] = [];
    let commanderEligible = false;
    let formatLegal = false;

    // Commander eligibility is evaluated from the card's front face. This is
    // relevant to transforming and modal double-faced cards in the command zone.
    const commanderFace = card.card_faces?.[0] ?? card;
    const typeLine = commanderFace.type_line?.toLowerCase() ?? '';
    const isLegendary = typeLine.includes('legendary');
    const isCreature = typeLine.includes('creature');
    const isPlaneswalker = typeLine.includes('planeswalker');
    const isVehicle = /\bvehicle\b/.test(typeLine);
    const isSpacecraft = /\bspacecraft\b/.test(typeLine);
    const hasPrintedPowerAndToughness = commanderFace.power !== undefined && commanderFace.toughness !== undefined;

    commanderEligible = isLegendary && (
      isCreature ||
      isPlaneswalker ||
      isVehicle ||
      (isSpacecraft && hasPrintedPowerAndToughness)
    );
    
    if (!isLegendary) {
      issues.push('Card must be legendary');
    }
    if (!commanderEligible && !isCreature && !isPlaneswalker && !isVehicle && !isSpacecraft) {
      issues.push('Card must be a creature or planeswalker, a Vehicle, or a Spacecraft with printed power and toughness');
    }
    if (!commanderEligible && isSpacecraft && !hasPrintedPowerAndToughness) {
      issues.push('A Spacecraft commander must have one or more printed power/toughness boxes');
    }

    // Check format legality
    const legalities = card.legalities || {};
    formatLegal = legalities[format] === 'legal';
    
    if (!formatLegal) {
      issues.push(`Card is not legal in ${format} (status: ${legalities[format] || 'unknown'})`);
    }

    // Arena availability can be satisfied by any Arena printing of this Oracle card.
    if (!arenaAvailable) {
      issues.push('Card is not available in Arena');
    }

    const isValid = commanderEligible && formatLegal && arenaAvailable;

    return {
      isValid,
      commanderEligible,
      formatLegal,
      arenaAvailable,
      issues
    };
  }
}
