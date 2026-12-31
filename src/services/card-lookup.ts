import type { ScryfallClient } from './scryfall-client.js';
import type { Prices, ScryfallCard } from '../types/scryfall-api.js';
import { CACHE_DURATIONS, ScryfallAPIError } from '../types/mcp-types.js';
import { SET_NUMBER } from '../utils/card-identity.js';

export type CardCacheType = 'card_details' | 'card_prices';
export const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { SET_NUMBER };

export function isCardName(identifier: string): boolean {
  return !CARD_ID.test(identifier) && !SET_NUMBER.test(identifier);
}

export interface CollectionResponse {
  data: ScryfallCard[];
  not_found?: Array<{ name?: string }>;
}

// Collection responses can be reordered or incomplete. Only explicit misses
// permit fuzzy fallback. Ambiguous or unaccounted names still need /named.
export function matchCollection(names: string[], response: CollectionResponse) {
  const matches = new Map<string, ScryfallCard | null>();
  const missing = new Set(response.not_found?.map(item => item.name?.trim().toLowerCase()));
  for (const name of names) {
    const key = name.toLowerCase();
    const candidates = response.data.filter(card =>
      card.name?.toLowerCase() === key || card.card_faces?.some(face => face.name?.toLowerCase() === key));
    if (missing.has(key)) {
      if (candidates.length === 0) matches.set(key, null);
    } else if (candidates.length === 1) {
      matches.set(key, candidates[0]);
    }
  }
  return matches;
}

// Metadata follows the cached object without mutating Scryfall's JSON or
// keeping evicted cards alive. Cache hits must never reset the retrieval time.
const observations = new WeakMap<ScryfallCard, number>();

export function recordCardFetch(card: ScryfallCard): void {
  observations.set(card, Date.now());
}

// Recommendation metadata is added to a copy, never the cached Scryfall object.
export function copyPriceObservation(source: ScryfallCard, result: ScryfallCard): void {
  const fetched = observations.get(source);
  if (fetched !== undefined) observations.set(result, fetched);
}

export function priceObservation(card: ScryfallCard) {
  const fetched = observations.get(card);
  return {
    fetchedAt: fetched === undefined ? undefined : new Date(fetched).toISOString(),
    expired: fetched !== undefined && Date.now() - fetched >= CACHE_DURATIONS.card_prices,
  };
}

export function currentQuote(card: ScryfallCard, currency: string): string | undefined {
  const label = card.prices?.[currency as keyof Prices];
  if (!label || !/^\d+(?:\.\d{1,2})?$/.test(label) || priceObservation(card).expired) return;
  const price = Number(label);
  if (Number.isFinite(price) && price > 0) return label;
}

// Leave headroom for the deck analyzer's 10,000-copy limit.
export function usdCents(card: ScryfallCard): number | undefined {
  const usd = currentQuote(card, 'usd');
  if (!usd) return;
  const cents = Math.round(Number(usd) * 100);
  if (cents > 0 && Number.isSafeInteger(cents * 10_000)) return cents;
}

/** Use the same lookup mode and freshness policy for a named quote and its comparisons. */
export async function resolveCardName(client: ScryfallClient, identifier: string, cacheType: CardCacheType,
  options: { allowFuzzy?: boolean; exactMiss?: boolean } = {}) {
  if (!options.exactMiss) {
    try {
      const card = await client.getCard({ identifier, match: 'exact' }, cacheType);
      return { card, fuzzy: false };
    } catch (error) {
      if (!(error instanceof ScryfallAPIError && error.status === 404) ||
          options.allowFuzzy === false || !isCardName(identifier)) throw error;
    }
  }
  return { card: await client.getCard({ identifier }, cacheType), fuzzy: true };
}
