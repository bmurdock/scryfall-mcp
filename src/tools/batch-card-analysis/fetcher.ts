import { ScryfallClient } from '../../services/scryfall-client.js';
import { resolveCardName, type CardCacheType } from '../../services/card-lookup.js';
import { RateLimitError, ScryfallAPIError, ValidationError } from '../../types/mcp-types.js';
import { ScryfallCard } from '../../types/scryfall-api.js';
import { currentRequestSignal, withRequestSignal } from '../../services/request-context.js';

// This bounds helper-level scheduling for injected clients. The production
// ScryfallClient still serializes upstream Scryfall request completion through
// its global RateLimiter.
const DEFAULT_CONCURRENCY = 4;

interface FetchCardsMapOptions {
  concurrency?: number;
  match?: 'fuzzy' | 'exact';
  fallbackToFuzzy?: boolean;
  cacheType?: CardCacheType;
}

export interface FuzzyCardResolution {
  requestedName: string;
  resolvedName: string;
}

export function formatFuzzyResolutions(resolutions: FuzzyCardResolution[]): string {
  if (!resolutions.length) return '';
  const lines = resolutions.map(({ requestedName, resolvedName }) => '• ' + requestedName + ' -> ' + resolvedName);
  return 'ℹ️ **Fuzzy name resolutions:**\n' + lines.join('\n') + '\n\n';
}

export interface FetchCardsMapResult {
  cards: Map<string, ScryfallCard>;
  notFound: string[];
  fuzzyResolutions: FuzzyCardResolution[];
  rateLimitError?: RateLimitError;
  fatalError?: unknown;
  attempted: number;
}

export function uniqueInOrder(values: string[]): string[] {
  return Array.from(new Set(values));
}

export async function fetchCardMapWithDiagnostics(
  scryfallClient: ScryfallClient,
  cardList: string[],
  options: FetchCardsMapOptions = {}
): Promise<FetchCardsMapResult> {
  const cards = new Map<string, ScryfallCard>();
  const notFound: string[] = [];
  const fuzzyResolutions: FuzzyCardResolution[] = [];
  let nextIndex = 0;
  let attempted = 0;
  const caller = currentRequestSignal();
  const batch = new AbortController();
  const signal = caller ? AbortSignal.any([caller, batch.signal]) : batch.signal;
  let rateLimitError: RateLimitError | undefined;
  let fatalError: unknown;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const match = options.match ?? 'fuzzy';
  const cacheType = options.cacheType ?? 'card_details';
  const exactMisses = new Set<string>();

  // Beyond one worker group, request exact names in collections. IDs, set
  // numbers and any unaccounted entries still go through individual lookups.
  if (match === 'exact' && cardList.length > DEFAULT_CONCURRENCY && scryfallClient.getCardCollections) {
    try {
      for await (const page of scryfallClient.getCardCollections(cardList, cacheType)) {
        for (const [name, card] of page) {
          if (card) cards.set(name, card);
          else if (options.fallbackToFuzzy) exactMisses.add(name);
          else notFound.push(name);
        }
      }
    } catch (error) {
      caller?.throwIfAborted();
      if (error instanceof RateLimitError) rateLimitError = error;
      else fatalError = error;
      batch.abort();
    }
  }
  const remaining = cardList.filter(name => !cards.has(name) && !notFound.includes(name));
  attempted = cardList.length - remaining.length;

  // Release just this batch's consumers. Other callers can still need a queued lookup.
  const resolveCard = (identifier: string) => withRequestSignal(signal, async () => {
    if (match !== 'exact') return scryfallClient.getCard({ identifier });
    const { card, fuzzy } = await resolveCardName(scryfallClient, identifier, cacheType,
      { allowFuzzy: !!options.fallbackToFuzzy, exactMiss: exactMisses.has(identifier) });
    if (fuzzy) fuzzyResolutions.push({ requestedName: identifier, resolvedName: card.name });
    return card;
  });

  const workerCount = Math.min(Math.max(1, concurrency), remaining.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!batch.signal.aborted && nextIndex < remaining.length) {
      caller?.throwIfAborted();
      const currentIndex = nextIndex;
      nextIndex += 1;
      attempted += 1;
      const cardName = remaining[currentIndex];

      try {
        const card = await resolveCard(cardName);
        cards.set(cardName, card);
      } catch (error) {
        caller?.throwIfAborted();
        if (batch.signal.aborted) break;
        if (error instanceof ScryfallAPIError && error.status === 404) {
          notFound.push(cardName);
          continue;
        }

        if (error instanceof RateLimitError) {
          rateLimitError = error;
        } else {
          fatalError = error;
        }
        batch.abort();
        break;
      }
    }
  });

  await Promise.all(workers);
  caller?.throwIfAborted();

  return {
    cards,
    notFound,
    fuzzyResolutions,
    rateLimitError,
    fatalError,
    attempted,
  };
}

export async function fetchBatchCards(
  scryfallClient: ScryfallClient,
  cardList: string[],
  options: FetchCardsMapOptions = {}
) {
  const result = await fetchCardMapWithDiagnostics(scryfallClient, uniqueInOrder(cardList), options);

  if (result.rateLimitError) {
    throw result.rateLimitError;
  }

  if (result.fatalError) {
    throw result.fatalError;
  }

  const { cards, notFound } = result;

  if (notFound.length > 0) {
    throw new ValidationError(`Cards not found: ${notFound.join(', ')}`);
  }

  return { cards: cardList.map(name => cards.get(name)!), fuzzyResolutions: result.fuzzyResolutions };
}

export async function fetchCardsWithConcurrency(
  scryfallClient: ScryfallClient,
  cardList: string[],
  concurrency = DEFAULT_CONCURRENCY
): Promise<ScryfallCard[]> {
  return (await fetchBatchCards(scryfallClient, cardList, { concurrency })).cards;
}
