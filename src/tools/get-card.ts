import { currentRequestSignal } from '../services/request-context.js';
import { isCardName } from '../services/card-lookup.js';
import { ScryfallClient } from '../services/scryfall-client.js';
import { 
  validateGetCardParams, 
  validateCardIdentifier 
} from '../utils/validators.js';
import { sanitizeCardIdentifier } from '../utils/query-sanitizer.js';
import { formatCard, formatCardDetails } from '../utils/formatters.js';
import { cardDetailOutput } from '../types/tool-outputs.js';
import { 
  ScryfallAPIError, 
  ValidationError,
  GetCardParams,
  RateLimitError
} from '../types/mcp-types.js';
import { generateRequestId } from '../types/mcp-errors.js';
import { SCRYFALL_LANGUAGE_CODES } from '../utils/scryfall-languages.js';
import { SET_CODE } from '../utils/card-identity.js';

/**
 * MCP Tool for retrieving a single Magic: The Gathering card
 */
export class GetCardTool {
  readonly name = 'get_card';
  readonly outputSchema = cardDetailOutput;
  readonly description = 'Get detailed information about a specific Magic: The Gathering card by name, set code+number, or Scryfall ID, with optional official rulings';
  
  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      identifier: {
        type: 'string',
        description: 'Card name, set code+collector number (e.g., "dom/123"), or Scryfall UUID'
      },
      set: {
        type: 'string',
        description: '3–8 character alphanumeric set code for disambiguating a card name',
        pattern: SET_CODE.source
      },
      lang: {
        type: 'string',
        description: 'Scryfall language code (default: en)',
        enum: [...SCRYFALL_LANGUAGE_CODES],
        default: 'en'
      },
      face: {
        type: 'string',
        enum: ['front', 'back'],
        description: 'Which face to show for double-faced cards'
      },
      include_rulings: {
        type: 'boolean',
        description: 'Include official Wizards rulings for the resolved card. Up to one additional Scryfall request.',
        default: false
      },
      include_image: {
        type: 'boolean',
        description: 'Include image URL in response',
        default: true
      }
    },
    required: ['identifier']
  };

  constructor(private readonly scryfallClient: ScryfallClient) {}

  async execute(args: unknown) {
    try {
      // Validate parameters
      const params = validateGetCardParams(args);
      
      // Sanitize and validate card identifier
      const sanitizedIdentifier = sanitizeCardIdentifier(params.identifier);
      validateCardIdentifier(sanitizedIdentifier);

      // Execute card lookup
      const card = await this.scryfallClient.getCard({
        identifier: sanitizedIdentifier,
        set: params.set,
        lang: params.lang,
        face: params.face
      });

      if (params.face === 'back' && !card.card_faces?.[1]) {
        return {
          content: [
            {
              type: 'text',
              text: `Back face is not available for "${card.name}".`
            }
          ],
          isError: true
        };
      }

      // Format detailed card information
      const requested = sanitizedIdentifier.toLowerCase();
      const names = [card, ...card.card_faces ?? []].flatMap(face => [face.name, face.printed_name]);
      const fuzzy = isCardName(sanitizedIdentifier) && !names.some(name => name?.toLowerCase() === requested);
      const structuredContent = { ...formatCard(card, params.include_image, params.face), fuzzy };
      const notice = fuzzy ? 'Fuzzy match: ' + sanitizedIdentifier + ' -> ' + card.name + '\n\n' : '';
      const rulings = params.include_rulings ? await officialRulings(this.scryfallClient, card.id) : undefined;
      const responseText = notice + formatCardDetails(card, structuredContent) + formatRulings(rulings);

      return {
        structuredContent: { ...structuredContent, ...(rulings && { rulings }) },
        content: [
          {
            type: 'text',
            text: responseText
          }
        ]
      };

    } catch (error) {
      currentRequestSignal()?.throwIfAborted();
      return {
        content: [{ type: 'text', text: this.lookupErrorMessage(error, args as GetCardParams) }],
        isError: true
      };
    }
  }

  private lookupErrorMessage(error: unknown, params?: GetCardParams): string {
    if (error instanceof ValidationError) return 'Validation error: ' + error.message;
    if (error instanceof RateLimitError) {
      const retry = error.retryAfter ? ' Retry after ' + error.retryAfter + 's.' : '';
      return 'Rate limit exceeded.' + retry + ' Please wait and try again.';
    }
    if (!(error instanceof ScryfallAPIError)) return this.formatGenericError(error, params);

    switch (error.status) {
      case 404:
        return 'Card not found: "' + (params?.identifier ?? 'unknown') + '". Check the card name, set code, or ID.';
      case 422:
        return 'Invalid card identifier format. Use card name, "SET/NUMBER", or Scryfall UUID.';
      case 429:
        return 'Rate limit exceeded. Please wait a moment and try again.';
      default:
        return 'Scryfall API error: ' + error.message;
    }
  }

  /**
   * Format generic errors with enhanced context and debugging information
   */
  private formatGenericError(error: unknown, params?: GetCardParams): string {
    let message = "**Unexpected Error Occurred**\n\n";
    
    // Basic error information
    if (error instanceof Error) {
      message += `**Error Type:** ${error.constructor.name}\n`;
      message += `**Message:** ${error.message}\n`;
      
      // Include stack trace in development
      if (process.env.NODE_ENV === 'development' && error.stack) {
        const stackLines = error.stack.split('\n').slice(0, 5);
        message += `**Stack Trace:** \n\`\`\`\n${stackLines.join('\n')}\n\`\`\`\n`;
      }
    } else {
      message += `**Error:** ${String(error)}\n`;
    }
    
    // Request context
    if (params) {
      message += `\n**Request Context:**\n`;
      message += `• Identifier: "${params.identifier}"\n`;
      if (params.set) message += `• Set: ${params.set}\n`;
      if (params.lang) message += `• Language: ${params.lang}\n`;
      if (params.face) message += `• Face: ${params.face}\n`;
      message += `• Include Image: ${params.include_image}\n`;
    }
    
    // Debugging suggestions
    message += `\n**Troubleshooting Steps:**\n`;
    message += `1. Verify the card identifier is correct\n`;
    message += `2. Check if the card exists in the specified set\n`;
    message += `3. Try using the card's full name or Scryfall ID\n`;
    message += `4. Verify network connectivity\n`;
    
    // Error correlation ID
    const correlationId = generateRequestId();
    message += `\n**Error ID:** ${correlationId}\n`;
    message += `*Please include this ID when reporting the issue.*`;
    
    return message;
  }
}

async function officialRulings(client: ScryfallClient, id: string) {
  try {
    const { entries, url, has_more } = await client.getRulings(id);
    const status = has_more ? 'partial' : 'complete';
    let message = 'Official Wizards of the Coast rulings via Scryfall.';
    if (has_more) message += ' Only the first page was checked.';
    else if (!entries.length) message = 'No official rulings listed by Scryfall.';
    return { status, entries, url, message };
  } catch (error) {
    currentRequestSignal()?.throwIfAborted();
    if (error instanceof RateLimitError) {
      const retry = error.retryAfter ? ' Retry after ' + error.retryAfter + 's.' : '';
      return { status: 'rate_limited', entries: [], retry_after_seconds: error.retryAfter,
        message: 'Official rulings unavailable due to rate limiting.' + retry };
    }
    if (!(error instanceof ScryfallAPIError)) throw error;
    return { status: 'unavailable', entries: [], message: 'Official rulings unavailable. Try again later.' };
  }
}

function formatRulings(rulings?: Awaited<ReturnType<typeof officialRulings>>) {
  if (!rulings) return '';
  const lines = ['**Official rulings**', rulings.message];
  for (const row of rulings.entries) lines.push('• ' + row.published_at + ' — ' + row.comment);
  if (rulings.url) lines.push('[Scryfall rulings](' + rulings.url + ')');
  return '\n\n' + lines.join('\n');
}
