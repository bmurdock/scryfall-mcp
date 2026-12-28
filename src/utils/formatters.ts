import { ScryfallCard, ScryfallSet, ScryfallSearchResponse } from '../types/scryfall-api.js';
import { cardManaCost, cardOracleText, cardTypeLine } from './card-faces.js';
import { cardOracleId } from './card-identity.js';
import { FormattedCard, FormattedSearchResult, FormattedSet } from '../types/mcp-types.js';
import { priceObservation } from '../services/card-lookup.js';

export function formatBrawlCardPool(format: 'brawl' | 'standardbrawl'): string {
  const label = format === 'brawl' ? 'Brawl' : 'Standard Brawl';
  return label + '-legal cards available on Arena (`f:' + format + ' game:arena`)';
}

export const COLORLESS_BRAWL_LANDS =
  'With a colorless commander, you may include any number of basic lands of one basic land type (rule 903.12e).';

export function formatPriceEvidence(card: ScryfallCard): string {
  const { fetchedAt } = priceObservation(card);
  const printing = card.set && card.collector_number ? card.set.toUpperCase() + ' #' + card.collector_number : card.set_name;
  return [printing, fetchedAt && 'retrieved ' + fetchedAt].filter(Boolean).join(' · ');
}

export function formatPrinting(card: ScryfallCard) {
  const printedName = card.printed_name ?? (card.card_faces?.some(face => face.printed_name)
    ? card.card_faces.map(face => face.printed_name ?? face.name).join(' // ') : undefined);
  return {
    id: card.id, oracle_id: cardOracleId(card), scryfall_uri: card.scryfall_uri,
    name: card.name, printed_name: printedName, lang: card.lang,
    set: card.set, collector_number: card.collector_number,
    price_fetched_at: priceObservation(card).fetchedAt,
  };
}

function printingLabel(card: FormattedCard): string {
  const set = card.set && card.collector_number ? card.set.toUpperCase() + ' #' + card.collector_number : undefined;
  const printed = card.printed_name !== card.name ? card.printed_name : undefined;
  return [set, card.lang, printed].filter(Boolean).join(' · ');
}

export function formatPromptPrice(card: ScryfallCard): string {
  if (priceObservation(card).expired) return 'Cached quote expired. Check get_card_prices.';
  if (!card.prices.usd) return 'Not available';
  const evidence = formatPriceEvidence(card);
  return '$' + card.prices.usd + (evidence ? ' (' + evidence + ')' : '');
}

export function formatPriceAmount(amount: string, currency: string): string {
  if (currency === 'usd') return `$${amount}`;
  if (currency === 'eur') return `€${amount}`;
  if (currency === 'tix') return `${amount} tix`;
  return `${amount} ${currency.toUpperCase()}`;
}

/**
 * Formats a Scryfall card for MCP response
 */
type CardFaceSelection = 'front' | 'back';

function selectCardFace(card: ScryfallCard, face?: CardFaceSelection) {
  if (!face || !card.card_faces?.length) {
    return undefined;
  }

  return face === 'back' ? card.card_faces[1] : card.card_faces[0];
}

/**
 * Formats a Scryfall card for MCP response
 */
export function formatCard(card: ScryfallCard, includeImage = true, face?: CardFaceSelection): FormattedCard {
  const selectedFace = selectCardFace(card, face);
  const mainFace = selectedFace || card.card_faces?.[0] || card;
  const printing = formatPrinting(card);
  const arenaId = (card as ScryfallCard & { arena_id?: number }).arena_id;
  
  return {
    ...printing,
    name: selectedFace?.name ?? printing.name,
    printed_name: selectedFace ? selectedFace.printed_name : printing.printed_name,
    mana_cost: selectedFace ? selectedFace.mana_cost : cardManaCost(card) || undefined,
    type_line: selectedFace?.type_line ?? cardTypeLine(card),
    oracle_text: formatOracleText(card, selectedFace),
    power: mainFace.power,
    toughness: mainFace.toughness,
    set_name: card.set_name,
    arena_id: arenaId,
    rarity: card.rarity,
    prices: priceObservation(card).expired ? {} : {
      usd: card.prices.usd ?? null,
      eur: card.prices.eur ?? null,
      tix: card.prices.tix ?? null
    },
    legalities: { ...card.legalities },
    image_url: includeImage ? getCardImageUrl(card, selectedFace) : undefined,
    color_identity: card.color_identity,
    games: card.games
  };
}

/**
 * Formats oracle text for multi-faced cards
 */
function formatOracleText(
  card: ScryfallCard,
  selectedFace?: NonNullable<ScryfallCard['card_faces']>[number]
): string | undefined {
  if (selectedFace) {
    return selectedFace.oracle_text;
  }
  if (card.layout === 'reversible_card') return cardOracleText(card) || undefined;

  if (card.card_faces && card.card_faces.length > 0) {
    return card.card_faces
      .map((face, index) => {
        const faceLabel = ['split', 'adventure', 'prepare', 'flip'].includes(card.layout)
          ? face.name : index === 0 ? 'Front' : 'Back';
        return `${faceLabel}: ${face.oracle_text || '(No text)'}`;
      })
      .join('\n\n');
  }
  return card.oracle_text;
}

/**
 * Gets the appropriate image URL for a card
 */
function getCardImageUrl(
  card: ScryfallCard,
  selectedFace?: NonNullable<ScryfallCard['card_faces']>[number]
): string | undefined {
  if (selectedFace) return selectedFace.image_uris?.normal ?? card.image_uris?.normal;

  // Prefer card-level image, fall back to first face
  const imageUris = card.image_uris || card.card_faces?.[0]?.image_uris;
  return imageUris?.normal;
}

/**
 * Formats legalities object to a more readable format
 */
export function playableLegalities(legalities: Record<string, string>): Record<string, string> {
  const formatted: Record<string, string> = {};
  
  // Only include formats where the card is legal or restricted
  Object.entries(legalities).forEach(([format, legality]) => {
    if (legality === 'legal' || legality === 'restricted') {
      formatted[format] = legality;
    }
  });
  
  return formatted;
}

/**
 * Formats search results for text display
 */
export function formatSearchResultsAsText(
  searchResponse: ScryfallSearchResponse | FormattedSearchResult,
  currentPage = 1,
  pageSize = 20,
  options: { allowPageNavigation?: boolean } = {}
): string {
  const { total_cards, has_more, warnings } = searchResponse;
  const allowPageNavigation = options.allowPageNavigation ?? true;
  const limit = Math.max(0, pageSize);
  const displayed = 'cards' in searchResponse
    ? searchResponse.cards.slice(0, limit)
    : searchResponse.data.slice(0, limit).map(card => formatCard(card, false));
  
  let result = `Found ${total_cards ?? displayed.length} card${(total_cards ?? displayed.length) !== 1 ? 's' : ''}`;
  
  if (allowPageNavigation && has_more && total_cards) {
    const totalPages = Math.ceil(total_cards / pageSize);
    result += ` (Page ${currentPage} of ${totalPages})`;
  }
  
  result += ':\n\n';
  
  // Add warnings if present
  if (warnings && warnings.length > 0) {
    result += '⚠️  **Warnings:**\n';
    warnings.forEach(warning => {
      result += `- ${warning}\n`;
    });
    result += '\n';
  }
  
  displayed.forEach((card, index) => {
    const cardNumber = (currentPage - 1) * pageSize + index + 1;
    result += formatCardAsText(card, cardNumber);
    result += '\n';
  });
  
  if (allowPageNavigation && (has_more || (total_cards && total_cards > currentPage * pageSize))) {
    const remainingCount = total_cards ? Math.max(0, total_cards - currentPage * pageSize) : 'many';
    result += `\n... and ${remainingCount} more cards. Use page parameter to see more results.`;
  } else if (!allowPageNavigation && (has_more || (total_cards && total_cards > displayed.length))) {
    const totalLabel = total_cards ? ` of ${total_cards}` : '';
    result += `\nShowing ${displayed.length}${totalLabel} matching cards (limited to the requested result count).`;
  }
  
  return result;
}

/**
 * Formats a single card for text display
 */
function formatCardAsText(formatted: FormattedCard, index?: number): string {
  let result = '';
  
  if (index) {
    result += `${index}. `;
  }
  
  result += `**${formatted.name}**`;
  
  if (formatted.mana_cost) {
    result += ` ${formatted.mana_cost}`;
  }
  
  result += `\n   ${formatted.type_line}`;
  
  if (formatted.power && formatted.toughness) {
    result += ` (${formatted.power}/${formatted.toughness})`;
  }
  
  result += `\n   *${formatted.set_name}* - ${formatted.rarity}`;
  const printing = printingLabel(formatted);
  if (printing) result += ' · ' + printing;
  
  if (formatted.prices.usd) {
    result += ` - $${formatted.prices.usd}`;
  }
  
  if (formatted.oracle_text) {
    // Truncate long oracle text for list view
    const truncatedText = formatted.oracle_text.length > 100 
      ? formatted.oracle_text.substring(0, 100) + '...'
      : formatted.oracle_text;
    result += `\n   ${truncatedText}`;
  }
  
  return result;
}

/**
 * Formats search results for JSON display
 */
export function formatSearchResultsAsJson(
  searchResponse: ScryfallSearchResponse,
  currentPage = 1,
  pageSize = 20
): FormattedSearchResult {
  const { total_cards, has_more, data: cards, warnings } = searchResponse;
  const displayed = Array.isArray(cards) ? cards.slice(0, Math.max(0, pageSize)) : [];
  const totalPages = total_cards ? Math.ceil(total_cards / pageSize) : undefined;
  
  return {
    total_cards: total_cards ?? cards.length,
    has_more,
    cards: displayed.map(card => formatCard(card)),
    warnings,
    page_info: {
      current_page: currentPage,
      total_pages: totalPages,
      next_page: has_more ? `page=${currentPage + 1}` : undefined
    }
  };
}

/**
 * Formats a single card for detailed display
 */
export function formatCardDetails(card: ScryfallCard, formatted = formatCard(card)): string {
  let result = `# ${formatted.name}\n\n`;
  
  if (formatted.mana_cost) {
    result += `**Mana Cost:** ${formatted.mana_cost}\n`;
  }
  
  result += `**Type:** ${formatted.type_line}\n`;
  
  if (formatted.power && formatted.toughness) {
    result += `**Power/Toughness:** ${formatted.power}/${formatted.toughness}\n`;
  }
  
  if (formatted.oracle_text) {
    result += `\n**Oracle Text:**\n${formatted.oracle_text}\n`;
  }
  
  result += `\n**Set:** ${formatted.set_name}\n`;
  const printing = printingLabel(formatted);
  if (printing) result += '**Printing:** ' + printing + '\n';
  result += `**Rarity:** ${formatted.rarity}\n`;
  if (card.artist) {
    result += `**Artist:** ${card.artist}\n`;
  }
  if (card.scryfall_uri) {
    result += `**Source:** Scryfall (${card.scryfall_uri})\n`;
  }
  
  // Prices
  const prices = Object.entries(formatted.prices)
    .filter(([, price]) => price)
    .map(([currency, price]) => `${currency.toUpperCase()}: ${formatPriceAmount(price!, currency)}`)
    .join(', ');
  
  if (prices) {
    result += '**Prices:** ' + prices + '\n';
    const evidence = formatPriceEvidence(card);
    if (evidence) result += evidence + '\n';
  } else if (priceObservation(card).expired) {
    result += 'The cached price has expired. Use get_card_prices for a new quote.\n';
  }
  
  // Legalities
  const legalFormats = Object.entries(playableLegalities(formatted.legalities))
    .map(([format, legality]) => `${format}: ${legality}`)
    .join(', ');
  
  if (legalFormats) {
    result += `**Legal in:** ${legalFormats}\n`;
  }
  
  if (formatted.image_url) {
    result += `\n**Image:** ${formatted.image_url}\n`;
  }
  
  return result;
}

/**
 * Formats a Scryfall set for MCP response
 */
export function formatSet(set: ScryfallSet): FormattedSet {
  return {
    name: set.name,
    code: set.code,
    type: set.set_type,
    released_at: set.released_at,
    card_count: set.card_count,
    digital: set.digital,
    icon_url: set.icon_svg_uri
  };
}

/**
 * Formats sets for text display
 */
export function formatSetsAsText(sets: ScryfallSet[]): string {
  if (sets.length === 0) {
    return 'No sets found.';
  }
  
  let result = `Found ${sets.length} set${sets.length !== 1 ? 's' : ''}:\n\n`;
  
  sets.forEach((set, index) => {
    result += `${index + 1}. **${set.name}** (${set.code.toUpperCase()})\n`;
    result += `   Type: ${set.set_type}`;
    
    if (set.released_at) {
      result += ` | Released: ${set.released_at}`;
    }
    
    result += ` | Cards: ${set.card_count}`;
    
    if (set.digital) {
      result += ' | Digital';
    }
    
    result += '\n\n';
  });
  
  return result;
}

/**
 * Formats card prices for display
 */
export function formatCardPrices(card: ScryfallCard, currency = 'usd'): string {
  let result = `# Prices for ${card.name}\n\n`;
  
  const prices = card.prices;
  
  if (currency === 'usd') {
    if (prices.usd) result += `**Paper:** $${prices.usd}\n`;
    if (prices.usd_foil) result += `**Foil:** $${prices.usd_foil}\n`;
    if (prices.usd_etched) result += `**Etched:** $${prices.usd_etched}\n`;
  } else if (currency === 'eur') {
    if (prices.eur) result += `**Paper:** €${prices.eur}\n`;
    if (prices.eur_foil) result += `**Foil:** €${prices.eur_foil}\n`;
  } else if (currency === 'tix') {
    if (prices.tix) result += `**MTGO:** ${prices.tix} tix\n`;
  }
  
  if (result === `# Prices for ${card.name}\n\n`) {
    result += 'No price data available for this currency.';
  }
  const evidence = formatPriceEvidence(card);
  if (evidence) result += '\n' + evidence + '\n';
  return result;
}
